import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RefObject } from 'react';
import { usePointerPosition, type ContainDimensions } from '../usePointerPosition.ts';
import { createPointerEvent } from '@/__tests__/fixtures/pointer.ts';
import { DEFAULT_VIEW_STATE, viewStateRef } from '../../contexts/view-state.ts';

const IMAGE = { width: 100, height: 100 };

type Rect = { left: number; top: number; width: number; height: number };
type ListenerRecord = { type: string; handler: EventListenerOrEventListenerObject };

function toDomRect({ left, top, width, height }: Rect): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function setClientViewport(
  el: HTMLDivElement,
  {
    left = 0,
    top = 0,
    width,
    height,
    offsetWidth = Math.round(width),
    offsetHeight = Math.round(height),
  }: { left?: number; top?: number; width: number; height: number; offsetWidth?: number; offsetHeight?: number }
) {
  Object.defineProperties(el, {
    clientLeft: { configurable: true, value: left },
    clientTop: { configurable: true, value: top },
    clientWidth: { configurable: true, value: width },
    clientHeight: { configurable: true, value: height },
    offsetWidth: { configurable: true, value: offsetWidth },
    offsetHeight: { configurable: true, value: offsetHeight },
  });
}

function createContainer(rect: Rect) {
  const el = document.createElement('div');
  const getBoundingClientRect = vi.fn(() => toDomRect(rect));
  el.getBoundingClientRect = getBoundingClientRect;
  setClientViewport(el, {
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  });
  el.setPointerCapture = vi.fn();
  el.releasePointerCapture = vi.fn();

  const added: ListenerRecord[] = [];
  const removed: ListenerRecord[] = [];
  // Keep real jsdom listener registration (so dispatchEvent() reaches the
  // handler) while recording every add/remove pair for leak assertions.
  const nativeAdd = Element.prototype.addEventListener.bind(el);
  const nativeRemove = Element.prototype.removeEventListener.bind(el);

  const addEventListener = vi
    .spyOn(el, 'addEventListener')
    .mockImplementation((type: string, handler: EventListenerOrEventListenerObject | null) => {
      if (!handler) return;
      added.push({ type, handler });
      nativeAdd(type, handler);
    });
  const removeEventListener = vi
    .spyOn(el, 'removeEventListener')
    .mockImplementation((type: string, handler: EventListenerOrEventListenerObject | null) => {
      if (!handler) return;
      removed.push({ type, handler });
      nativeRemove(type, handler);
    });

  return { el, getBoundingClientRect, addEventListener, removeEventListener, added, removed };
}

function createRef(el: HTMLDivElement | null): RefObject<HTMLDivElement | null> {
  return { current: el };
}

type Size = { width: number; height: number };

function createResizeEntry(borderBox: Size, contentBox: Size = borderBox): ResizeObserverEntry {
  return {
    contentRect: DOMRect.fromRect({ x: 0, y: 0, width: contentBox.width, height: contentBox.height }),
    contentBoxSize: [{ inlineSize: contentBox.width, blockSize: contentBox.height }],
    borderBoxSize: [{ inlineSize: borderBox.width, blockSize: borderBox.height }],
    devicePixelContentBoxSize: [],
    target: document.createElement('div'),
  };
}

class ControllableResizeObserver implements ResizeObserver {
  static instances: ControllableResizeObserver[] = [];

  callback: ResizeObserverCallback;
  observed: Element[] = [];
  box: ResizeObserverBoxOptions | undefined;
  disconnectCalls = 0;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    ControllableResizeObserver.instances.push(this);
  }

  observe(el: Element, options?: ResizeObserverOptions) {
    this.box = options?.box ?? 'content-box';
    if (!this.observed.includes(el)) this.observed.push(el);
  }

  unobserve(target: Element) {
    this.observed = this.observed.filter((observed) => observed !== target);
  }

  disconnect() {
    this.disconnectCalls += 1;
  }

  emit(borderBox: Size, contentBox: Size = borderBox) {
    this.callback([createResizeEntry(borderBox, contentBox)], this);
  }

  emitEmpty() {
    this.callback([], this);
  }
}

function pointerEvent(el: HTMLDivElement, overrides: Parameters<typeof createPointerEvent>[0] = {}) {
  return createPointerEvent<HTMLDivElement>({ target: el, currentTarget: el, ...overrides });
}

afterEach(() => {
  viewStateRef.current = DEFAULT_VIEW_STATE;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  ControllableResizeObserver.instances = [];
});

describe('usePointerPosition', () => {
  describe('contain dimensions', () => {
    it('computes centered contain dimensions on mount and reports them to onResize', () => {
      // container 400x200, square image => scale limited by height (2)
      const { el } = createContainer({ left: 0, top: 0, width: 400, height: 200 });
      const onResize = vi.fn();

      renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }));

      expect(onResize).toHaveBeenCalledTimes(1);
      const reported: ContainDimensions = onResize.mock.calls[0][0];
      expect(reported).toEqual({
        innerWidth: 200,
        innerHeight: 200,
        outerWidth: 400,
        outerHeight: 200,
        offsetX: 100,
        offsetY: 0,
        scale: 2,
      });
    });

    it('scales by width when the container is wider than tall', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 400, height: 400 });
      const onResize = vi.fn();

      renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: { width: 200, height: 100 }, onResize }));

      // scale = min(400/200, 400/100) = min(2, 4) = 2
      expect(onResize).toHaveBeenCalledWith(
        expect.objectContaining({ scale: 2, innerWidth: 400, innerHeight: 200, offsetX: 0, offsetY: 100 })
      );
    });

    it('scales by height when the container is taller than wide', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 400 });
      const onResize = vi.fn();

      renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: { width: 200, height: 100 }, onResize }));

      // scale = min(200/200, 400/100) = min(1, 4) = 1
      expect(onResize).toHaveBeenCalledWith(
        expect.objectContaining({ scale: 1, innerWidth: 200, innerHeight: 100, offsetX: 0, offsetY: 150 })
      );
    });

    it('recomputes and reports when imageSize changes, and uses the latest onResize callback', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const first = vi.fn();
      const second = vi.fn();

      const { rerender } = renderHook(
        ({ imageSize, onResize }: { imageSize: { width: number; height: number }; onResize: () => void }) =>
          usePointerPosition({ ref: createRef(el), imageSize, onResize }),
        { initialProps: { imageSize: IMAGE, onResize: first } }
      );

      expect(first).toHaveBeenCalledTimes(1);
      first.mockClear();

      rerender({ imageSize: { width: 50, height: 100 }, onResize: second });

      // Stale closure check: the *new* callback must be the one invoked.
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledWith(expect.objectContaining({ scale: 2, innerWidth: 100, innerHeight: 200 }));
    });

    it('does not throw when onResize is omitted', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 100, height: 100 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));
      expect(result.current.dimensionsRef.current.scale).toBe(1);
    });

    it('leaves dimensions untouched when the ref is null and never attached', () => {
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(null), imageSize: IMAGE }));

      expect(result.current.dimensionsRef.current).toEqual({
        innerWidth: 0,
        innerHeight: 0,
        outerWidth: 0,
        outerHeight: 0,
        offsetX: 0,
        offsetY: 0,
        scale: 1,
      });
      expect(
        result.current.getLocalCoords(pointerEvent(document.createElement('div'), { clientX: 42, clientY: 42 }))
      ).toEqual({
        x: 0,
        y: 0,
      });
    });

    it('maps from a measurement-only ref attached after mount', () => {
      const ref = createRef(null);
      const { result } = renderHook(() => usePointerPosition({ ref, imageSize: IMAGE }));
      const measuredStub = {
        getBoundingClientRect: () => toDomRect({ left: 10, top: 20, width: 400, height: 200 }),
      } as unknown as HTMLDivElement;

      act(() => {
        ref.current = measuredStub;
      });

      // The measurement-only stub deliberately has no scroll or listener API; those must not
      // be required for a live geometry read or the default zero-scroll coordinate mapping.
      expect(result.current.getLocalCoordsFromClientPoint(120, 34)).toEqual({ x: 5, y: 7 });
    });

    it('maps geometry when a measurement-only ref is present at mount', () => {
      const { el } = createContainer({ left: 10, top: 20, width: 400, height: 200 });
      Object.defineProperty(el, 'addEventListener', { configurable: true, value: undefined });
      Object.defineProperty(el, 'removeEventListener', { configurable: true, value: undefined });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      expect(result.current.getLocalCoordsFromClientPoint(120, 34)).toEqual({ x: 5, y: 7 });
    });

    it('keeps the last measured rect when the element is later detached from the ref', () => {
      const { el } = createContainer({ left: 10, top: 20, width: 400, height: 200 });
      const ref = createRef(el);
      const { result } = renderHook(() => usePointerPosition({ ref, imageSize: IMAGE }));

      act(() => {
        ref.current = null;
      });

      // cached rect: offsetX 100, offsetY 0, scale 2, x 10, y 20
      // clientX = 10 + 100 + 2*5 = 120 ; clientY = 20 + 0 + 2*7 = 34
      expect(result.current.getLocalCoords(pointerEvent(el, { clientX: 120, clientY: 34 }))).toEqual({ x: 5, y: 7 });
    });
  });

  describe('getLocalCoords', () => {
    it('maps client coordinates into image space, accounting for offset and scale', () => {
      const { el } = createContainer({ left: 50, top: 25, width: 400, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      // scale 2, offsetX 100, offsetY 0, rect origin (50, 25)
      const event = pointerEvent(el, { clientX: 50 + 100 + 2 * 10, clientY: 25 + 2 * 20 });
      expect(result.current.getLocalCoords(event)).toEqual({ x: 10, y: 20 });
    });

    it('maps pointer coordinates from the bordered client viewport after a scrollbar shrinks it', () => {
      const { el } = createContainer({ left: 50, top: 25, width: 415, height: 220 });
      // Match the classic 15px scrollbar fixture below: the border box stays 415px wide
      // while the client viewport shrinks from 400px to 385px.
      setClientViewport(el, { left: 2, top: 3, width: 385, height: 200, offsetWidth: 415, offsetHeight: 220 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));
      const dimensions = result.current.dimensionsRef.current;

      expect(dimensions).toMatchObject({
        outerWidth: 385,
        outerHeight: 200,
        scale: 2,
        offsetX: 92.5,
        offsetY: 0,
      });

      const event = pointerEvent(el, {
        clientX: 50 + 2 + dimensions.offsetX + dimensions.scale * 10,
        clientY: 25 + 3 + dimensions.offsetY + dimensions.scale * 20,
      });
      expect(result.current.getLocalCoords(event)).toEqual({ x: 10, y: 20 });
    });

    it('accounts for the container scroll offset without adding window scroll twice', () => {
      const { el } = createContainer({ left: 50, top: 25, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));
      el.scrollLeft = 8;
      el.scrollTop = 20;
      el.dispatchEvent(new Event('scroll'));

      // The element's own scroll shifts the document point (10, 20) from content-space
      // coordinates (20, 40) to scrollport-relative coordinates (12, 20), or client (62, 45).
      const event = pointerEvent(el, { clientX: 50 + 2 * 10 - 8, clientY: 25 + 2 * 20 - 20 });
      expect(result.current.getLocalCoords(event)).toEqual({ x: 10, y: 20 });
    });

    it('retains the latest container scroll offset if its ref is detached', () => {
      const { el } = createContainer({ left: 10, top: 20, width: 400, height: 200 });
      const ref = createRef(el);
      const { result } = renderHook(() => usePointerPosition({ ref, imageSize: IMAGE }));

      act(() => {
        el.scrollLeft = 8;
        el.scrollTop = 20;
        el.dispatchEvent(new Event('scroll'));
        ref.current = null;
      });

      // Cached rect has offsetX 100, offsetY 0, scale 2. The pointer maps to (5, 7)
      // only when the cached content-space scroll offset is restored after detachment.
      const event = pointerEvent(el, { clientX: 10 + 100 + 2 * 5 - 8, clientY: 20 + 2 * 7 - 20 });
      expect(result.current.getLocalCoords(event)).toEqual({ x: 5, y: 7 });
    });

    it('inverts a transient pan and zoom before returning document coordinates', () => {
      const { el } = createContainer({ left: 50, top: 25, width: 400, height: 200 });
      viewStateRef.current = {
        panX: 20,
        panY: -10,
        zoom: 2,
        fitScaleCompensation: 1,
        rotation: 0,
        fitToScreen: false,
      };
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      // The document point (10, 20) is at (120, 40) in the untransformed contain-fit viewport.
      // The view then scales around the viewport centre (200, 100) and pans by (20, -10).
      const event = pointerEvent(el, { clientX: 50 + 60, clientY: 25 - 30 });
      expect(result.current.getLocalCoords(event)).toEqual({ x: 10, y: 20 });
    });

    it('handles a negative client coordinate (outside the container)', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      // scale 2, offsetX/Y = 0
      expect(result.current.getLocalCoords(pointerEvent(el, { clientX: -20, clientY: -6 }))).toEqual({ x: -10, y: -3 });
    });

    it('does not add window scroll to viewport coordinates a second time', () => {
      // Window scrolling shifts both the event's client coordinates and the element's
      // getBoundingClientRect() position. Unlike the element's own scrollTop/scrollLeft,
      // window.scrollX/scrollY must not be added to that already viewport-relative pair.
      const { el } = createContainer({ left: 50, top: 40, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      const originalX = window.scrollX;
      const originalY = window.scrollY;
      Object.defineProperty(window, 'scrollX', { value: 30, configurable: true });
      Object.defineProperty(window, 'scrollY', { value: 20, configurable: true });
      try {
        // scale 2, offsets 0 => x = (clientX - 50) / 2
        expect(result.current.getLocalCoords(pointerEvent(el, { clientX: 50 + 2 * 10, clientY: 40 + 2 * 20 }))).toEqual(
          {
            x: 10,
            y: 20,
          }
        );
      } finally {
        Object.defineProperty(window, 'scrollX', { value: originalX, configurable: true });
        Object.defineProperty(window, 'scrollY', { value: originalY, configurable: true });
      }
    });

    it('re-measures the container on every call instead of using stale dimensions', () => {
      const rect: Rect = { left: 0, top: 0, width: 200, height: 200 };
      const { el, getBoundingClientRect } = createContainer(rect);
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      getBoundingClientRect.mockClear();

      act(() => {
        result.current.getLocalCoords(pointerEvent(el, { clientX: 20, clientY: 20 }));
      });

      expect(getBoundingClientRect).toHaveBeenCalled();
    });

    it('notifies onResize only when the measured fit changes', () => {
      //
      // Payload, derived from `calculateDimensions` over these fixtures:
      //   container 400x200 at (50, 25), image 100x100
      //   scaleX = 400/100 = 4, scaleY = 200/100 = 2  =>  scale = min(4, 2) = 2
      //   innerWidth  = 100 * 2 = 200      innerHeight = 100 * 2 = 200
      //   offsetX = (400 - 200) / 2 = 100  offsetY   = (200 - 200) / 2 = 0
      const { el, getBoundingClientRect } = createContainer({ left: 50, top: 25, width: 400, height: 200 });
      const onResize = vi.fn();
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }));

      // The mount effect already notified once; that is not what this test is about.
      expect(onResize).toHaveBeenCalledTimes(1);
      onResize.mockClear();

      const event = pointerEvent(el, { clientX: 70, clientY: 45 });

      act(() => {
        result.current.getLocalCoords(event);
      });
      expect(onResize).not.toHaveBeenCalled();

      // The SAME event object, so the coordinates are provably identical.
      act(() => {
        result.current.getLocalCoords(event);
      });

      // Re-reading the same fit must not make `useRect` repaint the previous crop rect.
      expect(onResize).not.toHaveBeenCalled();

      getBoundingClientRect.mockReturnValue(toDomRect({ left: 50, top: 25, width: 500, height: 200 }));
      act(() => {
        result.current.getLocalCoords(event);
      });

      expect(onResize).toHaveBeenCalledTimes(1);
      expect(onResize).toHaveBeenLastCalledWith({
        innerWidth: 200,
        innerHeight: 200,
        outerWidth: 500,
        outerHeight: 200,
        offsetX: 150,
        offsetY: 0,
        scale: 2,
      });
    });
  });

  describe('pointer capture lifecycle', () => {
    it.each([
      { width: 0, height: 200 },
      { width: 200, height: 0 },
    ])('refuses a collapsed viewport $width × $height and accepts a fresh press after expansion', (size) => {
      const { el, getBoundingClientRect } = createContainer({ left: 10, top: 20, ...size });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));
      expect(result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 7 }))).toBe(false);
      expect(el.setPointerCapture).not.toHaveBeenCalled();
      setClientViewport(el, { width: 200, height: 200 });
      getBoundingClientRect.mockReturnValue(toDomRect({ left: 10, top: 20, width: 200, height: 200 }));
      expect(result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 8 }))).toBe(true);
      expect(result.current.getLocalCoords(pointerEvent(el, { clientX: 30, clientY: 40 }))).toEqual({ x: 10, y: 10 });
      result.current.releasePointer();
    });

    it('cancels only the owning pointer on collapse and never commits a fabricated release', () => {
      const { el, getBoundingClientRect } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const lost = vi.fn();
      const { result } = renderHook(() =>
        usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onPointerLost: lost })
      );
      expect(result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 7 }))).toBe(true);
      setClientViewport(el, { width: 0, height: 200 });
      getBoundingClientRect.mockReturnValue(toDomRect({ left: 0, top: 0, width: 0, height: 200 }));
      expect(result.current.isPointerMoveValid(pointerEvent(el, { pointerId: 8 }))).toBe(false);
      expect(result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 8 }))).toBe(false);
      expect(lost).not.toHaveBeenCalled();
      expect(result.current.isPointerUpValid(pointerEvent(el, { button: 0, pointerId: 7 }))).toBe(false);
      expect(lost).toHaveBeenCalledExactlyOnceWith('cancelled');
      expect(el.releasePointerCapture).toHaveBeenCalledWith(7);
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(result.current.isPointerUpValid(pointerEvent(el, { button: 0, pointerId: 7 }))).toBe(false);
    });

    it('reuses the validated event measurement when mapping its coordinates', () => {
      const { el, getBoundingClientRect } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));
      const event = pointerEvent(el, { button: 0, pointerId: 7, clientX: 40, clientY: 60 });
      expect(result.current.isPointerDownValid(event)).toBe(true);
      getBoundingClientRect.mockClear();
      expect(result.current.getLocalCoords(event)).toEqual({ x: 20, y: 30 });
      expect(getBoundingClientRect).not.toHaveBeenCalled();
      result.current.releasePointer();
    });

    it('notifies the captured element of cancellation for tools using pointercancel', () => {
      const { el, getBoundingClientRect } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const cancelled = vi.fn();
      el.addEventListener('pointercancel', cancelled);
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));
      expect(result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 7 }))).toBe(true);
      setClientViewport(el, { width: 0, height: 200 });
      getBoundingClientRect.mockReturnValue(toDomRect({ left: 0, top: 0, width: 0, height: 200 }));
      expect(result.current.isPointerMoveValid(pointerEvent(el, { pointerId: 7 }))).toBe(false);
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(cancelled.mock.calls[0][0].pointerId).toBe(7);
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(el.releasePointerCapture).toHaveBeenCalledWith(7);
    });

    it('rejects non-primary buttons without capturing', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      for (const button of [1, 2, -1]) {
        let accepted: boolean | undefined;
        act(() => {
          accepted = result.current.isPointerDownValid(pointerEvent(el, { button, pointerId: 7 }));
        });
        expect(accepted).toBe(false);
      }

      expect(el.setPointerCapture).not.toHaveBeenCalled();
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(result.current.isMouseDown.current).toBe(false);
    });

    it('captures the first pointer and records it in pointerIdRef/isMouseDown', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      let accepted: boolean | undefined;
      act(() => {
        accepted = result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 3 }));
      });

      expect(accepted).toBe(true);
      expect(el.setPointerCapture).toHaveBeenCalledWith(3);
      expect(result.current.pointerIdRef.current).toBe(3);
      expect(result.current.isMouseDown.current).toBe(true);
    });

    it('clears the pointer claim when capture fails so a later press can start', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const setPointerCapture = el.setPointerCapture as ReturnType<typeof vi.fn>;
      setPointerCapture.mockImplementationOnce(() => {
        throw new DOMException('Pointer capture target is detached', 'NotFoundError');
      });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      let failedPressAccepted: boolean | undefined;
      act(() => {
        failedPressAccepted = result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 7 }));
      });

      expect(failedPressAccepted).toBe(false);
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(result.current.isMouseDown.current).toBe(false);
      expect(el.releasePointerCapture).toHaveBeenCalledWith(7);

      let laterPressAccepted: boolean | undefined;
      act(() => {
        laterPressAccepted = result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 8 }));
      });

      expect(laterPressAccepted).toBe(true);
      expect(result.current.pointerIdRef.current).toBe(8);
    });

    it('ignores a second concurrent pointer and keeps the first one active', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 1 }));
      });
      (el.setPointerCapture as ReturnType<typeof vi.fn>).mockClear();

      let second: boolean | undefined;
      act(() => {
        second = result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 2 }));
      });

      expect(second).toBe(false);
      expect(el.setPointerCapture).not.toHaveBeenCalledWith(2);
      expect(result.current.pointerIdRef.current).toBe(1);
    });

    it('accepts pointermove only for the captured pointer id', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 1 }));
      });

      let other: boolean | undefined;
      let own: boolean | undefined;
      act(() => {
        other = result.current.isPointerMoveValid(pointerEvent(el, { pointerId: 2 }));
        own = result.current.isPointerMoveValid(pointerEvent(el, { pointerId: 1 }));
      });

      expect(other).toBe(false);
      expect(own).toBe(true);
    });

    it('releases capture and clears all pointer state on pointerup of the active pointer', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 5 }));
      });

      let handled: boolean | undefined;
      act(() => {
        handled = result.current.isPointerUpValid(pointerEvent(el, { pointerId: 5 }));
      });

      expect(handled).toBe(true);
      expect(el.releasePointerCapture).toHaveBeenCalledWith(5);
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(result.current.isMouseDown.current).toBe(false);
    });

    it('refuses a non-primary release and leaves the captured pointer active', () => {
      // The symmetric half of `isPointerDownValid`'s `button !== 0` refusal. Without it a
      // right-button release mid left-drag is accepted on pointerId alone, so a tool area's
      // release path — commit, claim release, all of it — runs for a release the press never
      // made, and the tool areas' test doubles, which DO check `button`, pin behaviour the
      // product does not have.
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 5 }));
      });
      expect(result.current.isMouseDown.current).toBe(true);

      let handled: boolean | undefined;
      act(() => {
        handled = result.current.isPointerUpValid(pointerEvent(el, { button: 2, pointerId: 5 }));
      });

      // Refused, so it neither ends the gesture nor tears its tracking down: the real left
      // release still arrives and is the one that ends it.
      expect(handled).toBe(false);
      expect(el.releasePointerCapture).not.toHaveBeenCalled();
      expect(result.current.pointerIdRef.current).toBe(5);
      expect(result.current.isMouseDown.current).toBe(true);
    });

    it('leaves state untouched on pointerup from a different pointer id', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 1 }));
      });

      let handled: boolean | undefined;
      act(() => {
        handled = result.current.isPointerUpValid(pointerEvent(el, { pointerId: 99 }));
      });

      expect(handled).toBe(false);
      expect(el.releasePointerCapture).not.toHaveBeenCalled();
      expect(result.current.pointerIdRef.current).toBe(1);
      expect(result.current.isMouseDown.current).toBe(true);
    });

    it('releases capture and clears all pointer state on pointerup of a pointer id of 0', () => {
      // `0` is a legitimate `PointerEvent.pointerId` -- Pointer Events reserves only
      // `-1`, and whether a UA numbers from 0 is implementation-specific -- so it must
      // not be confused with the "no active pointer" sentinel. Defensive: no shipping
      // engine is known to do this, and the hook is not guarding a reported bug.
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 0 }));
      });

      expect(result.current.pointerIdRef.current).toBe(0);
      expect(el.setPointerCapture).toHaveBeenCalledWith(0);

      let handled: boolean | undefined;
      act(() => {
        handled = result.current.isPointerUpValid(pointerEvent(el, { pointerId: 0 }));
      });

      expect(handled).toBe(true);
      expect(el.releasePointerCapture).toHaveBeenCalledWith(0);
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(result.current.isMouseDown.current).toBe(false);
    });

    it('does not release a capture for a pointerup with no active pointer', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      let handled: boolean | undefined;
      act(() => {
        handled = result.current.isPointerUpValid(pointerEvent(el, { pointerId: 0 }));
      });

      expect(handled).toBe(false);
      expect(el.releasePointerCapture).not.toHaveBeenCalled();
    });

    it('never hands the null sentinel to releasePointerCapture from the cleanup guard', () => {
      // `isPointerUpValid` gates on `activePointerId.current === e.pointerId`, so an
      // event whose own `pointerId` is the `null` sentinel is the only way to reach
      // `clearEvent` with no active pointer -- which is exactly the state the
      // `activePointerId.current !== null` guard exists for. Deleting the guard calls
      // `releasePointerCapture(null)`, and this assertion is what says it must not.
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));
      const sentinelEvent = pointerEvent(el, { pointerId: null as unknown as number });

      let handled: boolean | undefined;
      act(() => {
        handled = result.current.isPointerUpValid(sentinelEvent);
      });

      expect(handled).toBe(true);
      expect(el.releasePointerCapture).not.toHaveBeenCalled();
      // The rest of the cleanup still runs, so a stray event cannot leave a stale
      // isMouseDown behind.
      expect(result.current.isMouseDown.current).toBe(false);
    });

    it('still clears state when releasePointerCapture throws (capture already lost)', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      vi.mocked(el.releasePointerCapture).mockImplementation(() => {
        throw new Error('InvalidPointerId');
      });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 4 }));
      });

      let handled: boolean | undefined;
      act(() => {
        handled = result.current.isPointerUpValid(pointerEvent(el, { pointerId: 4 }));
      });

      expect(handled).toBe(true);
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(result.current.isMouseDown.current).toBe(false);
    });

    it('allows a fresh pointer to be captured after a completed gesture', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 1 }));
      });
      act(() => {
        result.current.isPointerUpValid(pointerEvent(el, { pointerId: 1 }));
      });

      let accepted: boolean | undefined;
      act(() => {
        accepted = result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 2 }));
      });

      expect(accepted).toBe(true);
      expect(result.current.pointerIdRef.current).toBe(2);
    });
  });

  describe('pointercancel listener', () => {
    it('registers exactly one pointercancel listener on the container', () => {
      const { el, added } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      const cancels = added.filter((l) => l.type === 'pointercancel');
      expect(cancels).toHaveLength(1);
    });

    it('removes the pointercancel listener on unmount using the identical handler reference', () => {
      const { el, added, removed } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { unmount } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      const registered = added.find((l) => l.type === 'pointercancel');
      expect(registered).toBeDefined();

      unmount();

      const unregistered = removed.find((l) => l.type === 'pointercancel');
      expect(unregistered).toBeDefined();
      // Same function identity => no leaked listener.
      expect(unregistered!.handler).toBe(registered!.handler);
      expect(removed.filter((l) => l.type === 'pointercancel')).toHaveLength(1);
    });

    it('resets pointer state when a native pointercancel for the active pointer arrives', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 1 }));
      });
      expect(result.current.isMouseDown.current).toBe(true);

      act(() => {
        const event = new Event('pointercancel', { bubbles: true });
        Object.defineProperty(event, 'pointerId', { value: 1 });
        el.dispatchEvent(event);
      });

      expect(result.current.pointerIdRef.current).toBeNull();
      expect(result.current.isMouseDown.current).toBe(false);

      // a new pointer can now be captured
      let accepted: boolean | undefined;
      act(() => {
        accepted = result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 2 }));
      });
      expect(accepted).toBe(true);
    });

    it('tracks pointercancel when the ref appears and changes during an active gesture', () => {
      const first = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const second = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const ref = createRef(null);
      const { result } = renderHook(() => usePointerPosition({ ref, imageSize: IMAGE }));

      act(() => {
        ref.current = first.el;
        result.current.isPointerDownValid(pointerEvent(first.el, { pointerId: 1 }));
      });
      expect(first.added.filter((listener) => listener.type === 'pointercancel')).toHaveLength(1);

      act(() => {
        ref.current = second.el;
      });
      act(() => {
        const event = new Event('pointercancel', { bubbles: true });
        Object.defineProperty(event, 'pointerId', { value: 1 });
        first.el.dispatchEvent(event);
      });

      expect(result.current.pointerIdRef.current).toBeNull();
      expect(first.removed.filter((listener) => listener.type === 'pointercancel')).toHaveLength(1);
      expect(second.added.filter((listener) => listener.type === 'pointercancel')).toHaveLength(1);

      let accepted: boolean | undefined;
      act(() => {
        accepted = result.current.isPointerDownValid(pointerEvent(second.el, { pointerId: 2 }));
      });
      expect(accepted).toBe(true);

      act(() => {
        const event = new Event('pointercancel', { bubbles: true });
        Object.defineProperty(event, 'pointerId', { value: 2 });
        second.el.dispatchEvent(event);
      });
      expect(result.current.pointerIdRef.current).toBeNull();
    });

    it('keeps the active cancellation listener when the ref object is replaced', () => {
      const first = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const second = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result, rerender } = renderHook(
        ({ ref }: { ref: RefObject<HTMLDivElement | null> }) => usePointerPosition({ ref, imageSize: IMAGE }),
        { initialProps: { ref: createRef(first.el) } }
      );

      act(() => {
        result.current.isPointerDownValid(pointerEvent(first.el, { pointerId: 1 }));
      });
      rerender({ ref: createRef(second.el) });

      expect(first.removed.filter((listener) => listener.type === 'pointercancel')).toHaveLength(0);
      expect(second.added.filter((listener) => listener.type === 'pointercancel')).toHaveLength(0);

      act(() => {
        const event = new Event('pointercancel', { bubbles: true });
        Object.defineProperty(event, 'pointerId', { value: 1 });
        first.el.dispatchEvent(event);
      });

      expect(result.current.pointerIdRef.current).toBeNull();
      expect(first.removed.filter((listener) => listener.type === 'pointercancel')).toHaveLength(1);
      expect(second.added.filter((listener) => listener.type === 'pointercancel')).toHaveLength(1);
    });

    it('ignores pointercancel from a pointer that is not active', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 1 }));
      });

      act(() => {
        const event = new Event('pointercancel', { bubbles: true });
        Object.defineProperty(event, 'pointerId', { value: 42 });
        el.dispatchEvent(event);
      });

      expect(result.current.pointerIdRef.current).toBe(1);
      expect(result.current.isMouseDown.current).toBe(true);
    });

    it('stops reacting to pointercancel after unmount', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result, unmount } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      act(() => {
        result.current.isPointerDownValid(pointerEvent(el, { button: 0, pointerId: 1 }));
      });

      unmount();

      expect(() => {
        const event = new Event('pointercancel', { bubbles: true });
        Object.defineProperty(event, 'pointerId', { value: 1 });
        el.dispatchEvent(event);
      }).not.toThrow();
    });

    it('registers no pointercancel listener when the ref is null at mount', () => {
      const { added } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      renderHook(() => usePointerPosition({ ref: createRef(null), imageSize: IMAGE }));
      expect(added.filter((l) => l.type === 'pointercancel')).toHaveLength(0);
    });
  });

  /**
   * A pointer whose end the application never hears about (PEWORK-213, the chaos spec's "a stroke that
   * never ends"). Real Chrome, measured: a `pointerup` swallowed before the app sees it is still
   * followed by `lostpointercapture` with `buttons === 0`; a capture released while the button is down
   * gives `lostpointercapture` with `buttons === 1`, and the release then arrives as a `pointerup`
   * on whatever element is under the pointer, bubbling to `window`.
   *
   * The recovery is opt-in: a caller that passes `onPointerLost` is told once, after the hook has
   * dropped the pointer, and finishes its own gesture. Everything is gated by the tracked pointer id.
   */
  describe('lost pointer recovery (onPointerLost)', () => {
    type LostOutcome = 'ended' | 'cancelled';

    function nativePointerEvent(
      type: string,
      { pointerId, buttons, button = 0 }: { pointerId: number; buttons?: number; button?: number }
    ): Event {
      const event = new Event(type, { bubbles: true });
      Object.defineProperties(event, {
        pointerId: { value: pointerId },
        buttons: { value: buttons },
        button: { value: button },
      });
      return event;
    }

    function setup(options: { onPointerLost?: (outcome: LostOutcome) => void } = {}) {
      const container = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const hook = renderHook(
        (props: { onPointerLost?: (outcome: LostOutcome) => void }) =>
          usePointerPosition({ ref: createRef(container.el), imageSize: IMAGE, ...props }),
        { initialProps: options }
      );
      const press = (pointerId: number) => {
        let accepted: boolean | undefined;
        act(() => {
          accepted = hook.result.current.isPointerDownValid(pointerEvent(container.el, { button: 0, pointerId }));
        });
        return accepted;
      };
      const dispatchOnContainer = (event: Event) => act(() => void container.el.dispatchEvent(event));
      const dispatchOnWindow = (event: Event) => act(() => void window.dispatchEvent(event));
      return { ...container, ...hook, press, dispatchOnContainer, dispatchOnWindow };
    }

    it('ends the gesture once when the capture is lost and no button is down, so the next press is accepted', () => {
      const onPointerLost = vi.fn();
      const { result, press, dispatchOnContainer } = setup({ onPointerLost });
      expect(press(1)).toBe(true);

      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 0 }));

      expect(onPointerLost).toHaveBeenCalledTimes(1);
      expect(onPointerLost).toHaveBeenCalledWith('ended');
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(result.current.isMouseDown.current).toBe(false);
      expect(press(2)).toBe(true);
    });

    it('tells the caller after the hook has dropped the pointer, never before', () => {
      const seen: Array<number | null | 'hook not rendered'> = [];
      let latest: { pointerIdRef: { current: number | null } } | null = null;
      const { result, press, dispatchOnContainer } = setup({
        onPointerLost: () => seen.push(latest ? latest.pointerIdRef.current : 'hook not rendered'),
      });
      latest = result.current;
      press(4);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 4, buttons: 0 }));
      expect(seen).toEqual([null]);
    });

    it('finalises the abandoned gesture before a new press of the same pointer starts its own', () => {
      const order: string[] = [];
      let latest: { pointerIdRef: { current: number | null } } | null = null;
      const { result, el, press } = setup({
        onPointerLost: (outcome) => order.push(`lost:${outcome}:tracked=${latest?.pointerIdRef.current}`),
      });
      latest = result.current;
      expect(press(1)).toBe(true);

      // No pointerup, no cancel, no lostpointercapture: the same pointer presses again, which it can only do
      // after its previous press ended.
      expect(press(1)).toBe(true);

      expect(order).toEqual(['lost:ended:tracked=null']);
      expect(result.current.pointerIdRef.current).toBe(1);
      expect(result.current.isMouseDown.current).toBe(true);
      expect(el.setPointerCapture).toHaveBeenCalledTimes(2);
    });

    it('does not let a stale gesture be absorbed by the next one: one finalisation per abandoned press', () => {
      const onPointerLost = vi.fn();
      const { result, press } = setup({ onPointerLost });
      press(1);
      press(1);
      press(1);
      expect(onPointerLost).toHaveBeenCalledTimes(2);
      expect(result.current.pointerIdRef.current).toBe(1);
    });

    it('ignores every event of a pointer it does not track', () => {
      const onPointerLost = vi.fn();
      const { result, press, dispatchOnContainer, dispatchOnWindow } = setup({ onPointerLost });
      press(1);

      expect(press(2)).toBe(false);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 2, buttons: 0 }));
      // Arm the window watch with the tracked pointer, then send it foreign events.
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 1 }));
      dispatchOnWindow(nativePointerEvent('pointerup', { pointerId: 2, buttons: 0 }));
      dispatchOnWindow(nativePointerEvent('pointermove', { pointerId: 2, buttons: 0 }));
      dispatchOnWindow(nativePointerEvent('pointercancel', { pointerId: 2, buttons: 0 }));

      expect(onPointerLost).not.toHaveBeenCalled();
      expect(result.current.pointerIdRef.current).toBe(1);
      expect(result.current.isMouseDown.current).toBe(true);
    });

    it('keeps the gesture alive when the capture is lost while the button is still pressed', () => {
      const onPointerLost = vi.fn();
      const { result, el, press, dispatchOnContainer, dispatchOnWindow } = setup({ onPointerLost });
      press(1);

      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 1 }));
      dispatchOnWindow(nativePointerEvent('pointermove', { pointerId: 1, buttons: 1 }));

      expect(onPointerLost).not.toHaveBeenCalled();
      expect(result.current.pointerIdRef.current).toBe(1);
      expect(result.current.isMouseDown.current).toBe(true);
      expect(result.current.isPointerMoveValid(pointerEvent(el, { pointerId: 1 }))).toBe(true);
    });

    it('ends a gesture whose capture was lost with the button down when the release lands on another element', () => {
      const onPointerLost = vi.fn();
      const { result, press, dispatchOnContainer, dispatchOnWindow } = setup({ onPointerLost });
      press(1);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 1 }));

      dispatchOnWindow(nativePointerEvent('pointerup', { pointerId: 1, buttons: 0, button: 0 }));
      // The same release seen again, or a later one, finds nothing to end.
      dispatchOnWindow(nativePointerEvent('pointerup', { pointerId: 1, buttons: 0, button: 0 }));

      expect(onPointerLost).toHaveBeenCalledTimes(1);
      expect(onPointerLost).toHaveBeenCalledWith('ended');
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(press(1)).toBe(true);
    });

    it('still ends exactly once and leaves no listener behind when the capture is lost twice while held', () => {
      const onPointerLost = vi.fn();
      const removeFromWindow = vi.spyOn(window, 'removeEventListener');
      const { result, press, removed, dispatchOnContainer, dispatchOnWindow } = setup({ onPointerLost });
      press(1);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 1 }));
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 1 }));

      dispatchOnWindow(nativePointerEvent('pointerup', { pointerId: 1, buttons: 0, button: 0 }));
      dispatchOnWindow(nativePointerEvent('pointerup', { pointerId: 1, buttons: 0, button: 0 }));

      expect(onPointerLost).toHaveBeenCalledTimes(1);
      expect(result.current.pointerIdRef.current).toBeNull();
      const windowRemovals = removeFromWindow.mock.calls.filter(([type]) => type === 'pointerup');
      expect(windowRemovals.length).toBeGreaterThan(0);
      expect(removed.some((listener) => listener.type === 'lostpointercapture')).toBe(true);
    });

    it('does not take a non-primary release for the end of the primary press', () => {
      const onPointerLost = vi.fn();
      const { result, press, dispatchOnContainer, dispatchOnWindow } = setup({ onPointerLost });
      press(1);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 3 }));

      dispatchOnWindow(nativePointerEvent('pointerup', { pointerId: 1, buttons: 1, button: 2 }));

      expect(onPointerLost).not.toHaveBeenCalled();
      expect(result.current.pointerIdRef.current).toBe(1);
    });

    it('ends a gesture whose capture was lost when the pointer is next seen with no button down', () => {
      const onPointerLost = vi.fn();
      const { result, press, dispatchOnContainer, dispatchOnWindow } = setup({ onPointerLost });
      press(1);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 1 }));

      // The button was released outside the browser window, where no `pointerup` can be delivered.
      dispatchOnWindow(nativePointerEvent('pointermove', { pointerId: 1, buttons: 0, button: -1 }));

      expect(onPointerLost).toHaveBeenCalledTimes(1);
      expect(onPointerLost).toHaveBeenCalledWith('ended');
      expect(result.current.pointerIdRef.current).toBeNull();
    });

    it('reports a cancellation of a pointer whose capture was already lost as cancelled, not ended', () => {
      const onPointerLost = vi.fn();
      const { result, press, dispatchOnContainer, dispatchOnWindow } = setup({ onPointerLost });
      press(1);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 1 }));

      dispatchOnWindow(nativePointerEvent('pointercancel', { pointerId: 1, buttons: 0 }));

      expect(onPointerLost).toHaveBeenCalledTimes(1);
      expect(onPointerLost).toHaveBeenCalledWith('cancelled');
      expect(result.current.pointerIdRef.current).toBeNull();
    });

    it('is exactly once when the capture loss is followed by the pointerup itself', () => {
      const onPointerLost = vi.fn();
      const { result, el, press, dispatchOnContainer } = setup({ onPointerLost });
      press(1);

      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 0 }));
      let upAccepted: boolean | undefined;
      act(() => {
        upAccepted = result.current.isPointerUpValid(pointerEvent(el, { button: 0, pointerId: 1 }));
      });

      expect(onPointerLost).toHaveBeenCalledTimes(1);
      expect(upAccepted).toBe(false);
    });

    it('is exactly once when the pointerup arrives first and the capture loss follows it (the normal order)', () => {
      const onPointerLost = vi.fn();
      const { result, el, press, dispatchOnContainer, dispatchOnWindow } = setup({ onPointerLost });
      press(1);

      let upAccepted: boolean | undefined;
      act(() => {
        upAccepted = result.current.isPointerUpValid(pointerEvent(el, { button: 0, pointerId: 1 }));
      });
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 0 }));
      dispatchOnWindow(nativePointerEvent('pointerup', { pointerId: 1, buttons: 0, button: 0 }));

      expect(upAccepted).toBe(true);
      expect(onPointerLost).not.toHaveBeenCalled();
    });

    it('stops watching when the owner releases the pointer itself', () => {
      const onPointerLost = vi.fn();
      const { result, press, dispatchOnContainer, dispatchOnWindow } = setup({ onPointerLost });
      press(1);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 1 }));

      act(() => result.current.releasePointer());
      dispatchOnWindow(nativePointerEvent('pointerup', { pointerId: 1, buttons: 0, button: 0 }));

      expect(onPointerLost).not.toHaveBeenCalled();
    });

    it('removes every listener it added when the hook unmounts mid-gesture', () => {
      const onPointerLost = vi.fn();
      const addToWindow = vi.spyOn(window, 'addEventListener');
      const removeFromWindow = vi.spyOn(window, 'removeEventListener');
      const { unmount, press, added, removed, dispatchOnContainer } = setup({ onPointerLost });
      press(1);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 1 }));

      const windowAdds = addToWindow.mock.calls.filter(([type]) =>
        ['pointerup', 'pointermove', 'pointercancel'].includes(String(type))
      );
      expect(windowAdds.length).toBeGreaterThan(0);
      unmount();

      for (const [type, handler] of windowAdds) {
        expect(removeFromWindow).toHaveBeenCalledWith(type, handler);
      }
      const lostAdded = added.filter((listener) => listener.type === 'lostpointercapture');
      expect(lostAdded).toHaveLength(1);
      expect(removed.some((listener) => listener.handler === lostAdded[0]!.handler)).toBe(true);
      window.dispatchEvent(nativePointerEvent('pointerup', { pointerId: 1, buttons: 0, button: 0 }));
      expect(onPointerLost).not.toHaveBeenCalled();
    });

    it('calls the latest callback, not the one from the render that took the press', () => {
      const first = vi.fn();
      const second = vi.fn();
      const { press, rerender, dispatchOnContainer } = setup({ onPointerLost: first });
      press(1);
      rerender({ onPointerLost: second });

      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 0 }));

      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);
    });

    it("does not take the owner's own release of the capture for a loss, even if the browser reports it at once", () => {
      const onPointerLost = vi.fn();
      const { result, el, press } = setup({ onPointerLost });
      press(1);
      // A UA that dispatches `lostpointercapture` from inside `releasePointerCapture` would otherwise make a
      // normal release look like a lost one while the hook still tracks the pointer.
      (el.releasePointerCapture as ReturnType<typeof vi.fn>).mockImplementation(() => {
        el.dispatchEvent(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 0 }));
      });

      act(() => {
        result.current.releasePointer();
      });

      expect(onPointerLost).not.toHaveBeenCalled();
      expect(result.current.pointerIdRef.current).toBeNull();
    });

    it('takes its capture-loss listener off once, however often the owner releases the pointer afterwards', () => {
      const { result, press, added, removed } = setup({ onPointerLost: vi.fn() });
      press(1);

      act(() => {
        result.current.releasePointer();
        result.current.releasePointer();
      });

      const lostAdded = added.filter((listener) => listener.type === 'lostpointercapture');
      expect(lostAdded).toHaveLength(1);
      expect(removed.filter((listener) => listener.handler === lostAdded[0]!.handler)).toHaveLength(1);
    });

    it('does not conclude anything from a lostpointercapture that carries no buttons value', () => {
      const onPointerLost = vi.fn();
      const { result, press, dispatchOnContainer } = setup({ onPointerLost });
      press(1);

      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1 }));

      expect(onPointerLost).not.toHaveBeenCalled();
      expect(result.current.pointerIdRef.current).toBe(1);
    });

    it('watches window only while the press is still held after the capture was lost', () => {
      const addToWindow = vi.spyOn(window, 'addEventListener');
      const { press, dispatchOnContainer } = setup({ onPointerLost: vi.fn() });
      press(1);

      // Nothing is listening on window during an ordinary press, and a loss that ends the press adds nothing.
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 0 }));

      const windowWatches = addToWindow.mock.calls.filter(([type]) =>
        ['pointerup', 'pointermove', 'pointercancel'].includes(String(type))
      );
      expect(windowWatches).toEqual([]);
    });

    it('changes nothing for a caller that does not pass onPointerLost', () => {
      const { result, press, added, dispatchOnContainer } = setup();
      press(1);

      expect(added.filter((listener) => listener.type === 'lostpointercapture')).toHaveLength(0);
      dispatchOnContainer(nativePointerEvent('lostpointercapture', { pointerId: 1, buttons: 0 }));
      // First pointer wins, exactly as before, even for a press of the same pointer.
      expect(press(1)).toBe(false);
      expect(press(2)).toBe(false);
      expect(result.current.pointerIdRef.current).toBe(1);
    });
  });

  describe('mouse chord that releases the primary button', () => {
    function press(onPointerLost?: (outcome: 'ended' | 'cancelled') => void) {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const cancelled = vi.fn();
      el.addEventListener('pointercancel', cancelled);
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onPointerLost }));
      expect(result.current.isPointerDownValid(pointerEvent(el, { pointerId: 1, buttons: 1 }))).toBe(true);
      const move = (overrides: Parameters<typeof createPointerEvent>[0]) =>
        result.current.isPointerMoveValid(pointerEvent(el, { pointerId: 1, button: -1, ...overrides }));
      return { el, result, cancelled, move };
    }

    it.each([
      ['right', 2],
      ['middle', 4],
      ['middle and right', 6],
    ])('cancels once and releases the capture when %s is still held', (_held, buttons) => {
      const { el, result, cancelled, move } = press();

      expect(move({ button: 0, buttons })).toBe(false);
      expect(move({ buttons })).toBe(false);

      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(el.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(1);
      expect(result.current.pointerIdRef.current).toBeNull();
      expect(result.current.isMouseDown.current).toBe(false);
      expect(result.current.isPointerDownValid(pointerEvent(el, { pointerId: 1, buttons: 1 }))).toBe(true);
      result.current.releasePointer();
    });

    it('reports the chord as cancelled to a caller with loss recovery', () => {
      const lost = vi.fn();
      const { result, cancelled, move } = press(lost);

      expect(move({ button: 0, buttons: 4 })).toBe(false);
      expect(move({ buttons: 4 })).toBe(false);

      expect(lost).toHaveBeenCalledExactlyOnceWith('cancelled');
      expect(cancelled).not.toHaveBeenCalled();
      expect(result.current.pointerIdRef.current).toBeNull();
    });

    it.each([
      ['mouse with no buttons reported', { buttons: 0 }],
      ['mouse with the primary button alone', { buttons: 1 }],
      ['mouse after a secondary release with primary held', { button: 2, buttons: 1 }],
      ['mouse holding primary and right', { buttons: 3 }],
      ['mouse holding primary and middle', { buttons: 5 }],
      ['touch', { pointerType: 'touch' as const, buttons: 4 }],
      ['pen with the barrel button', { pointerType: 'pen' as const, buttons: 2 }],
      ['pen eraser', { pointerType: 'pen' as const, buttons: 32 }],
      ['another pointer', { pointerId: 2, buttons: 4 }],
    ])('keeps the press for %s', (_case, overrides) => {
      const { el, result, cancelled, move } = press();

      expect(move(overrides)).toBe(!('pointerId' in overrides));

      expect(cancelled).not.toHaveBeenCalled();
      expect(el.releasePointerCapture).not.toHaveBeenCalled();
      expect(result.current.isPointerUpValid(pointerEvent(el, { pointerId: 1, buttons: 0 }))).toBe(true);
    });
  });

  describe('container scroll listener', () => {
    it('registers once and removes the same handler on unmount', () => {
      const { el, added, removed } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { unmount } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      const registered = added.find((listener) => listener.type === 'scroll');
      expect(registered).toBeDefined();
      expect(added.filter((listener) => listener.type === 'scroll')).toHaveLength(1);

      unmount();

      const unregistered = removed.find((listener) => listener.type === 'scroll');
      expect(unregistered?.handler).toBe(registered?.handler);
      expect(removed.filter((listener) => listener.type === 'scroll')).toHaveLength(1);
    });

    it('does not subscribe when the ref only supports adding listeners', () => {
      const { el, added } = createContainer({ left: 10, top: 20, width: 400, height: 200 });
      Object.defineProperty(el, 'removeEventListener', { configurable: true, value: undefined });
      const { result, unmount } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      expect(result.current.getLocalCoordsFromClientPoint(120, 34)).toEqual({ x: 5, y: 7 });
      expect(added.filter((listener) => listener.type === 'scroll')).toHaveLength(0);
      expect(added.filter((listener) => listener.type === 'pointercancel')).toHaveLength(0);
      expect(() => unmount()).not.toThrow();
    });
  });

  describe('resize observer integration', () => {
    it('schedules a single throttled recompute when ResizeObserver reports a resize', () => {
      vi.useFakeTimers();
      vi.stubGlobal('ResizeObserver', ControllableResizeObserver);

      const rect: Rect = { left: 0, top: 0, width: 200, height: 200 };
      const { el, getBoundingClientRect } = createContainer(rect);
      const onResize = vi.fn();

      renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }));
      expect(ControllableResizeObserver.instances).toHaveLength(2);
      const observer = ControllableResizeObserver.instances[0];
      expect(observer.observed).toEqual([el]);
      expect(ControllableResizeObserver.instances.map((item) => item.box)).toEqual(['border-box', 'content-box']);
      expect(ControllableResizeObserver.instances[1].observed).toEqual([el]);
      onResize.mockClear();
      getBoundingClientRect.mockClear();

      getBoundingClientRect.mockReturnValue(toDomRect({ left: 0, top: 0, width: 500, height: 100 }));
      setClientViewport(el, { width: 500, height: 100 });

      act(() => {
        observer.emit({ width: 500, height: 100 });
      });

      // Throttled: nothing until the frame runs.
      expect(onResize).not.toHaveBeenCalled();
      expect(getBoundingClientRect).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(32);
      });

      expect(onResize).toHaveBeenCalledTimes(1);
      expect(getBoundingClientRect).toHaveBeenCalled();
      // The live 500x100 client viewport scales by 1 and leaves a 200px gap
      // on each horizontal side.
      expect(onResize).toHaveBeenCalledWith(
        expect.objectContaining({ scale: 1, innerWidth: 100, innerHeight: 100, offsetX: 200, offsetY: 0 })
      );
    });

    it('uses the client viewport when a scrollbar shrinks it without resizing the border box', () => {
      vi.useFakeTimers();
      vi.stubGlobal('ResizeObserver', ControllableResizeObserver);

      const { el, getBoundingClientRect } = createContainer({ left: 5, top: 6, width: 415, height: 220 });
      setClientViewport(el, { left: 2, top: 2, width: 400, height: 200, offsetWidth: 415, offsetHeight: 220 });
      const onResize = vi.fn();

      renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }));
      onResize.mockClear();
      getBoundingClientRect.mockClear();

      // A classic 15px vertical scrollbar changes the client width but leaves the
      // border box at 415x220. ResizeObserver reports its content box by default.
      setClientViewport(el, { left: 2, top: 2, width: 385, height: 200, offsetWidth: 415, offsetHeight: 220 });
      act(() => {
        ControllableResizeObserver.instances[0].emit({ width: 415, height: 220 }, { width: 385, height: 200 });
        vi.advanceTimersByTime(32);
      });

      expect(onResize).toHaveBeenCalledTimes(1);
      expect(getBoundingClientRect).toHaveBeenCalled();
      // The visible client area is 385x200. It is height-limited at scale 2 and
      // leaves a 92.5px horizontal gap, regardless of the 415px border box.
      expect(onResize).toHaveBeenCalledWith(
        expect.objectContaining({
          outerWidth: 385,
          outerHeight: 200,
          scale: 2,
          innerWidth: 200,
          innerHeight: 200,
          offsetX: 92.5,
          offsetY: 0,
        })
      );
    });

    it('uses the container origin from getBoundingClientRect for coordinate mapping after a resize', () => {
      vi.useFakeTimers();
      vi.stubGlobal('ResizeObserver', ControllableResizeObserver);

      const rect: Rect = { left: 33, top: 44, width: 10, height: 10 };
      const { el, getBoundingClientRect } = createContainer(rect);
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      getBoundingClientRect.mockReturnValue(toDomRect({ left: 33, top: 44, width: 200, height: 200 }));
      setClientViewport(el, { width: 200, height: 200 });
      act(() => {
        ControllableResizeObserver.instances[0].emit({ width: 200, height: 200 });
        vi.advanceTimersByTime(32);
      });

      // scale 2, offsets 0 => x = (clientX - 33) / 2
      expect(result.current.getLocalCoords(pointerEvent(el, { clientX: 33 + 2 * 5, clientY: 44 + 2 * 6 }))).toEqual({
        x: 5,
        y: 6,
      });
    });

    it('ignores an empty ResizeObserver entries batch', () => {
      vi.useFakeTimers();
      vi.stubGlobal('ResizeObserver', ControllableResizeObserver);

      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const onResize = vi.fn();
      renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }));
      onResize.mockClear();

      act(() => {
        ControllableResizeObserver.instances[0].emitEmpty();
        vi.advanceTimersByTime(32);
      });

      expect(onResize).not.toHaveBeenCalled();
    });

    it('coalesces multiple resize notifications into a single frame callback', () => {
      vi.useFakeTimers();
      vi.stubGlobal('ResizeObserver', ControllableResizeObserver);

      const { el, getBoundingClientRect } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const onResize = vi.fn();
      renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }));
      onResize.mockClear();

      getBoundingClientRect.mockReturnValue(toDomRect({ left: 0, top: 0, width: 500, height: 500 }));
      setClientViewport(el, { width: 500, height: 500 });

      act(() => {
        ControllableResizeObserver.instances[0].emit({ width: 300, height: 300 });
        ControllableResizeObserver.instances[1].emit({ width: 400, height: 400 });
        ControllableResizeObserver.instances[0].emit({ width: 500, height: 500 });
        vi.advanceTimersByTime(64);
      });

      // Only the latest pending frame survives => a single call.
      expect(onResize).toHaveBeenCalledTimes(1);
    });

    it('does not resize when the observer never fires', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const onResize = vi.fn();
      renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }));

      expect(ControllableResizeObserver.instances).toHaveLength(0);
      expect(onResize).toHaveBeenCalledTimes(1);
    });

    it('disconnects both observers and cancels the pending frame on unmount', () => {
      vi.useFakeTimers();
      vi.stubGlobal('ResizeObserver', ControllableResizeObserver);

      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');
      const { unmount } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));
      expect(ControllableResizeObserver.instances).toHaveLength(2);

      const observer = ControllableResizeObserver.instances[0];
      act(() => {
        observer.emit({ width: 300, height: 300 });
      });
      cancelSpy.mockClear();

      unmount();

      expect(observer.disconnectCalls).toBe(1);
      expect(ControllableResizeObserver.instances[1].disconnectCalls).toBe(1);
      expect(cancelSpy).toHaveBeenCalled();
    });

    it('tolerates a missing ResizeObserver global', () => {
      vi.stubGlobal('ResizeObserver', undefined);
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const onResize = vi.fn();

      expect(() =>
        renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }))
      ).not.toThrow();
      expect(onResize).toHaveBeenCalledTimes(1);
    });

    it('tolerates a null container (no element observed, no listener registered)', () => {
      vi.stubGlobal('ResizeObserver', ControllableResizeObserver);
      const onResize = vi.fn();

      expect(() =>
        renderHook(() => usePointerPosition({ ref: createRef(null), imageSize: IMAGE, onResize }))
      ).not.toThrow();
      expect(ControllableResizeObserver.instances).toHaveLength(0);
      expect(onResize).not.toHaveBeenCalled();
    });
  });

  describe('devicePixelRatio independence', () => {
    it('derives scale from layout pixels only, not from window.devicePixelRatio', () => {
      const original = window.devicePixelRatio;
      const { el } = createContainer({ left: 0, top: 0, width: 400, height: 200 });
      const onResize = vi.fn();

      Object.defineProperty(window, 'devicePixelRatio', { value: 3, configurable: true });
      try {
        renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }));
        expect(onResize).toHaveBeenCalledWith(expect.objectContaining({ scale: 2, innerWidth: 200, innerHeight: 200 }));
      } finally {
        Object.defineProperty(window, 'devicePixelRatio', { value: original, configurable: true });
      }
    });
  });

  describe('edge cases', () => {
    it('propagates non-finite client coordinates as NaN without throwing', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      const coords = result.current.getLocalCoords(pointerEvent(el, { clientX: NaN, clientY: NaN }));

      expect(Number.isNaN(coords.x)).toBe(true);
      expect(Number.isNaN(coords.y)).toBe(true);
    });

    it('collapses infinite client coordinates to NaN through the view transform', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      const coords = result.current.getLocalCoords(pointerEvent(el, { clientX: Infinity, clientY: -Infinity }));

      // Even with zero rotation the inverse-view math evaluates
      // `translated.x * cos - translated.y * sin` with `sin === 0`, and
      // `(-Infinity) * 0` is NaN, so an infinite client coordinate cannot
      // survive the transform and the mapped coordinate is NaN rather than
      // Infinity.
      expect(Number.isNaN(coords.x)).toBe(true);
      expect(Number.isNaN(coords.y)).toBe(true);
    });

    it('tolerates a null event target for coordinate mapping', () => {
      // `getLocalCoords` reads layout from the container ref, not from the event's target,
      // so a detached / null-targeted pointer event must map just like a targeted one.
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      const coords = result.current.getLocalCoords(pointerEvent(el, { clientX: 10, clientY: 20, target: null }));

      expect(coords).toEqual({ x: 5, y: 10 });
    });

    it('maps captured client coordinates through the same current fit as a pointer event', () => {
      const { el } = createContainer({ left: 25, top: 40, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      const eventCoords = result.current.getLocalCoords(pointerEvent(el, { clientX: 45, clientY: 70 }));
      const capturedCoords = result.current.getLocalCoordsFromClientPoint(45, 70);

      expect(capturedCoords).toEqual(eventCoords);
    });

    it('does not throw for a zero-size container and reports a zero scale to onResize', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 0, height: 0 });
      const onResize = vi.fn();
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE, onResize }));

      expect(onResize).toHaveBeenCalledWith(
        expect.objectContaining({ scale: 0, outerWidth: 0, outerHeight: 0, innerWidth: 0, innerHeight: 0 })
      );

      // A zero scale means dividing by zero, so the mapped coordinates are NaN rather than
      // finite. This pins the current behaviour: the call must not throw.
      const coords = result.current.getLocalCoords(pointerEvent(el, { clientX: 0, clientY: 0 }));
      expect(Number.isNaN(coords.x)).toBe(true);
      expect(Number.isNaN(coords.y)).toBe(true);
    });

    // Desired behaviour: non-finite client coordinates are clamped to the document origin
    // rather than leaking NaN into downstream drawing / masking math. The hook currently
    // propagates NaN, so this tripwire is expected to fail until the guard lands.
    it.fails('clamps non-finite client coordinates to {0,0}', () => {
      const { el } = createContainer({ left: 0, top: 0, width: 200, height: 200 });
      const { result } = renderHook(() => usePointerPosition({ ref: createRef(el), imageSize: IMAGE }));

      const coords = result.current.getLocalCoords(pointerEvent(el, { clientX: NaN, clientY: NaN }));

      expect(coords).toEqual({ x: 0, y: 0 });
    });
  });
});
