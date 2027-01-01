import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { RefObject } from 'react';
import { usePointerPosition } from '../usePointerPosition.ts';
import { useResizeObserverRAF } from '../useResizeObserver.ts';
import type { Pos } from '../../contexts/general-types.ts';

type MockResizeObserverInstance = {
  callback: ResizeObserverCallback;
  observe: ReturnType<typeof vi.fn>;
  unobserve: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};

function createMockResizeObserver() {
  let instance: MockResizeObserverInstance | null = null;
  const instances: MockResizeObserverInstance[] = [];

  class MockResizeObserver implements MockResizeObserverInstance {
    callback: ResizeObserverCallback;
    observe: ReturnType<typeof vi.fn>;
    unobserve: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      this.observe = vi.fn();
      this.unobserve = vi.fn();
      this.disconnect = vi.fn();
      instance = this;
      instances.push(this);
    }
  }

  return { MockResizeObserver, getInstance: () => instance, getInstances: () => instances };
}

function makeElement(rect: Partial<DOMRect> = {}) {
  return {
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 100,
      bottom: 100,
      width: 100,
      height: 100,
      toJSON: () => {},
      ...rect,
    }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as HTMLElement;
}

function makeEntry(width: number, height: number, contentWidth = width, contentHeight = height): ResizeObserverEntry {
  return {
    contentRect: {
      x: 0,
      y: 0,
      width: contentWidth,
      height: contentHeight,
      top: 0,
      left: 0,
      right: contentWidth,
      bottom: contentHeight,
      toJSON: () => {},
    },
    contentBoxSize: [{ inlineSize: contentWidth, blockSize: contentHeight }],
    borderBoxSize: [{ inlineSize: width, blockSize: height }],
    devicePixelContentBoxSize: [],
    target: makeElement(),
  };
}

describe('useResizeObserverRAF', () => {
  let getInstance: () => MockResizeObserverInstance | null;
  let getInstances: () => MockResizeObserverInstance[];

  beforeEach(() => {
    vi.useFakeTimers();
    const { MockResizeObserver, getInstance: getInst, getInstances: getInsts } = createMockResizeObserver();
    getInstance = getInst;
    getInstances = getInsts;
    vi.spyOn(globalThis, 'ResizeObserver').mockImplementation(MockResizeObserver as unknown as typeof ResizeObserver);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('calls onResize with the element position and the observed border box size', () => {
    const el = makeElement({ left: 10, top: 20 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    expect(instance).not.toBeNull();
    expect(instance!.observe).toHaveBeenCalled();

    instance!.callback([makeEntry(50, 60)], instance! as unknown as ResizeObserver);

    expect(onResize).not.toHaveBeenCalled();

    vi.advanceTimersByTime(16);

    expect(onResize).toHaveBeenCalledWith({ x: 10, y: 20, width: 50, height: 60 });
  });

  it('reports the border box, not the content box, for a bordered element', () => {
    // `x`/`y` come from the viewport-relative getBoundingClientRect(), so the size
    // has to come from the same box. A border makes contentRect smaller, and
    // mixing the two reported a position and a size that disagreed.
    const el = makeElement({ left: 3, top: 4 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    // borderBox 100x100 (the default measured size), contentBox 92x92 (4px border).
    instance!.callback([makeEntry(100, 100, 92, 92)], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 3, y: 4, width: 100, height: 100 });
  });

  it('falls back to the measured border box when the entry carries no border box size', () => {
    const el = makeElement({ left: 5, top: 6 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    const entry = makeEntry(50, 60);
    instance!.callback([{ ...entry, borderBoxSize: [] }], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    // makeElement measures 100x100; the fallback must stay on the border box rather
    // than resurrecting the content box.
    expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 5, y: 6, width: 100, height: 100 });
  });

  it('throttles consecutive resize notifications to one per animation frame', () => {
    const el = makeElement();
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    instance!.callback([makeEntry(30, 40)], instance! as unknown as ResizeObserver);
    instance!.callback([makeEntry(70, 80)], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith({ x: 0, y: 0, width: 70, height: 80 });
    expect(onResize).not.toHaveBeenCalledWith({ x: 0, y: 0, width: 30, height: 40 });
  });

  it('uses the current element position instead of the initial one for resize notifications', () => {
    const el = makeElement({ left: 10, top: 20 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    el.getBoundingClientRect = () => ({
      left: 40,
      top: 50,
      right: 140,
      bottom: 150,
      width: 100,
      height: 100,
      x: 40,
      y: 50,
      toJSON: () => {},
    });

    const instance = getInstance();
    instance!.callback([makeEntry(70, 80)], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    expect(onResize).toHaveBeenCalledWith({ x: 40, y: 50, width: 70, height: 80 });
  });

  it('recomputes pointer coordinates on the first gesture after a resize', () => {
    const el = makeElement({ left: 10, top: 20, width: 200, height: 100 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const { result } = renderHook(() => usePointerPosition({ ref, imageSize: { width: 100, height: 50 } }));

    el.getBoundingClientRect = () => ({
      left: 50,
      top: 60,
      width: 300,
      height: 150,
      right: 350,
      bottom: 210,
      x: 50,
      y: 60,
      toJSON: () => {},
    });

    const event = {
      pointerId: 1,
      clientX: 180,
      clientY: 120,
      button: 0,
      currentTarget: { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() },
    } as unknown as React.PointerEvent<HTMLElement>;

    expect(result.current.getLocalCoords(event)).toEqual({ x: 43.333333333333336, y: 20 });
  });

  it('does not set up an observer when the ref is null', () => {
    const ref = { current: null } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    expect(getInstance()).toBeNull();
    expect(onResize).not.toHaveBeenCalled();
  });

  it('does not set up an observer when ResizeObserver is undefined', () => {
    vi.spyOn(globalThis, 'ResizeObserver').mockImplementation(undefined as unknown as typeof ResizeObserver);
    const el = makeElement();
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    expect(getInstance()).toBeNull();
  });

  it('disconnects the observer on unmount', () => {
    const el = makeElement();
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    const { unmount } = renderHook(() => useResizeObserverRAF(ref, onResize));
    unmount();

    expect(getInstance()!.disconnect).toHaveBeenCalled();
  });

  it('reports a collapsed element as a zero-size rect', () => {
    const el = makeElement({ left: 7, top: 8 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    instance!.callback([makeEntry(0, 0)], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 7, y: 8, width: 0, height: 0 });
  });

  it('ignores an empty entries batch', () => {
    const el = makeElement();
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    instance!.callback([], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    expect(onResize).not.toHaveBeenCalled();
  });

  it('notifies the latest onResize callback after a re-render', () => {
    const el = makeElement({ left: 1, top: 2 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const first = vi.fn();
    const second = vi.fn();

    const { rerender } = renderHook(
      ({ onResize }: { onResize: (size: Pos) => void }) => useResizeObserverRAF(ref, onResize),
      { initialProps: { onResize: first } }
    );

    rerender({ onResize: second });

    const instance = getInstance();
    instance!.callback([makeEntry(10, 20)], instance! as unknown as ResizeObserver);
    vi.advanceTimersByTime(16);

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledExactlyOnceWith({ x: 1, y: 2, width: 10, height: 20 });
  });

  it('cancels a pending animation frame on unmount', () => {
    const el = makeElement();
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    const { unmount } = renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    instance!.callback([makeEntry(20, 20)], instance! as unknown as ResizeObserver);

    unmount();

    vi.advanceTimersByTime(16);

    expect(onResize).not.toHaveBeenCalled();
  });

  it('reports a partial zero-dimension rect (zero width only)', () => {
    const el = makeElement({ left: 10, top: 20 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    instance!.callback([makeEntry(0, 40)], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 10, y: 20, width: 0, height: 40 });
  });

  it('reports a partial zero-dimension rect (zero height only)', () => {
    const el = makeElement({ left: 10, top: 20 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    instance!.callback([makeEntry(40, 0)], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 10, y: 20, width: 40, height: 0 });
  });

  it('falls back to rect dimensions when borderBoxSize entry lacks inlineSize and blockSize', () => {
    const el = makeElement({ left: 3, top: 4, width: 80, height: 60 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    const entry = { ...makeEntry(50, 60), borderBoxSize: [{} as ResizeObserverSize] };
    instance!.callback([entry], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 3, y: 4, width: 80, height: 60 });
  });

  it('uses the measured rect for a non-finite border box size instead of reporting NaN', () => {
    const el = makeElement({ left: 0, top: 0 });
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    const entry = {
      ...makeEntry(50, 60),
      borderBoxSize: [{ inlineSize: NaN, blockSize: NaN }],
    };
    instance!.callback([entry], instance! as unknown as ResizeObserver);

    vi.advanceTimersByTime(16);

    expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 0, width: 100, height: 100 });
  });

  it('does not throw when entry.borderBoxSize is undefined, and reports the measured rect', () => {
    const el = makeElement();
    const ref = { current: el } as RefObject<HTMLElement | null>;
    const onResize = vi.fn();

    renderHook(() => useResizeObserverRAF(ref, onResize));

    const instance = getInstance();
    const entry = {
      ...makeEntry(50, 60),
      borderBoxSize: undefined as unknown as ResizeObserverSize[],
    };

    expect(() => {
      instance!.callback([entry], instance! as unknown as ResizeObserver);
      vi.advanceTimersByTime(16);
    }).not.toThrow();

    expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 0, width: 100, height: 100 });
  });

  describe('border-box contract (PEWORK-570)', () => {
    const fire = (entries: ResizeObserverEntry[]) => {
      const instance = getInstance()!;
      instance.callback(entries, instance as unknown as ResizeObserver);
      vi.advanceTimersByTime(16);
    };
    const mount = (rect: Partial<DOMRect> = {}) => {
      const ref = { current: makeElement(rect) } as RefObject<HTMLElement | null>;
      const onResize = vi.fn();
      const view = renderHook(() => useResizeObserverRAF(ref, onResize));
      return { onResize, ...view };
    };

    it('observes the BORDER box, so a border-only or padding-only change notifies', () => {
      mount();

      expect(getInstances()).toHaveLength(2);
      expect(getInstances()[0].observe).toHaveBeenCalledExactlyOnceWith(expect.anything(), { box: 'border-box' });
    });

    it('also observes the CONTENT box, so a border added to a fixed-size element still notifies', () => {
      mount();

      // A border or padding added inside a fixed border box shrinks the client area without changing the border
      // box, so only a content-box observation reports it, and the fit scale is measured from the client area.
      expect(getInstances()[1].observe).toHaveBeenCalledExactlyOnceWith(expect.anything(), { box: 'content-box' });
      expect(getInstances()[0].observe.mock.calls[0][0]).toBe(getInstances()[1].observe.mock.calls[0][0]);
    });

    it('reports the latest entry when several arrive in one callback', () => {
      const { onResize } = mount({ left: 2, top: 3 });

      fire([makeEntry(10, 10), makeEntry(30, 40)]);

      expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 2, y: 3, width: 30, height: 40 });
    });

    it('reports the border box size, not the smaller content box, with a nonzero viewport origin', () => {
      const { onResize } = mount({ left: 12, top: 7 });

      fire([makeEntry(120, 80, 100, 60)]);

      expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 12, y: 7, width: 120, height: 80 });
    });

    it('falls back to the measured rect for an empty borderBoxSize list', () => {
      const { onResize } = mount({ left: 1, top: 1, width: 70, height: 50 });

      fire([{ ...makeEntry(5, 5), borderBoxSize: [] }]);

      expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 1, y: 1, width: 70, height: 50 });
    });

    it('falls back per size: a good inline size with a negative block size takes the rect for the block only', () => {
      const { onResize } = mount({ left: 0, top: 0, width: 90, height: 55 });

      fire([{ ...makeEntry(5, 5), borderBoxSize: [{ inlineSize: 30, blockSize: -4 }] }]);

      expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 0, width: 30, height: 55 });
    });

    it('skips the callback, rather than fabricating a size, when the measured rect is not finite either', () => {
      const { onResize } = mount({ left: 0, top: 0, width: NaN, height: NaN });

      fire([{ ...makeEntry(5, 5), borderBoxSize: [{ inlineSize: NaN, blockSize: NaN }] }]);

      expect(onResize).not.toHaveBeenCalled();
    });

    it('skips the callback when the viewport origin is not finite', () => {
      const { onResize } = mount({ left: NaN, top: 0 });

      fire([makeEntry(10, 10)]);

      expect(onResize).not.toHaveBeenCalled();
    });

    it('still reports a legitimate collapse to zero in both sizes', () => {
      const { onResize } = mount({ left: 4, top: 4, width: 0, height: 0 });

      fire([makeEntry(0, 0)]);

      expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 4, y: 4, width: 0, height: 0 });
    });

    it('reports only the last geometry of two rapid changes inside one frame', () => {
      const { onResize } = mount();

      const instance = getInstance()!;
      instance.callback([makeEntry(10, 10)], instance as unknown as ResizeObserver);
      instance.callback([makeEntry(20, 20)], instance as unknown as ResizeObserver);
      vi.advanceTimersByTime(16);

      expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 0, width: 20, height: 20 });
    });

    it('does not call back for a frame that was pending at unmount, and disconnects once', () => {
      const { onResize, unmount } = mount();

      const instance = getInstance()!;
      instance.callback([makeEntry(10, 10)], instance as unknown as ResizeObserver);
      unmount();
      vi.advanceTimersByTime(16);

      expect(onResize).not.toHaveBeenCalled();
      expect(instance.disconnect).toHaveBeenCalledTimes(1);
      expect(getInstances()[0].disconnect).toHaveBeenCalledTimes(1);
    });

    it('uses the measured rect when the border box size is infinite', () => {
      // Kills: dropping Number.isFinite from usableSize.
      const { onResize } = mount({ left: 1, top: 2, width: 70, height: 50 });

      fire([{ ...makeEntry(5, 5), borderBoxSize: [{ inlineSize: Infinity, blockSize: Infinity }] }]);

      expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 1, y: 2, width: 70, height: 50 });
    });

    it('reads the viewport origin when the frame runs, not when the entry was delivered', () => {
      // Kills: reading getBoundingClientRect() in the observer callback instead of inside the frame.
      const el = makeElement({ left: 1, top: 2 });
      const ref = { current: el } as RefObject<HTMLElement | null>;
      const onResize = vi.fn();
      renderHook(() => useResizeObserverRAF(ref, onResize));
      const instance = getInstance()!;

      instance.callback([makeEntry(10, 10)], instance as unknown as ResizeObserver);
      el.getBoundingClientRect = () => ({
        left: 9,
        top: 8,
        right: 109,
        bottom: 108,
        width: 100,
        height: 100,
        x: 9,
        y: 8,
        toJSON: () => {},
      });
      vi.advanceTimersByTime(16);

      expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 9, y: 8, width: 10, height: 10 });
    });

    it('skips, rather than fabricating a zero, when only the width cannot be measured', () => {
      // Kills: dropping `width === null` from the skip guard, or `?? 0` on the width.
      const { onResize } = mount({ left: 0, top: 0, width: NaN, height: 70 });

      fire([{ ...makeEntry(5, 5), borderBoxSize: [{ inlineSize: NaN, blockSize: 50 }] }]);

      expect(onResize).not.toHaveBeenCalled();
    });

    it('skips, rather than fabricating a zero, when only the height cannot be measured', () => {
      // Kills: dropping `height === null` from the skip guard, or `?? 0` on the height.
      const { onResize } = mount({ left: 0, top: 0, width: 70, height: NaN });

      fire([{ ...makeEntry(5, 5), borderBoxSize: [{ inlineSize: 50, blockSize: NaN }] }]);

      expect(onResize).not.toHaveBeenCalled();
    });

    it('skips the callback when only the top of the viewport origin is not finite', () => {
      // Kills: dropping the rect.top finite check (the existing case only breaks `left`).
      const { onResize } = mount({ left: 0, top: NaN });

      fire([makeEntry(10, 10)]);

      expect(onResize).not.toHaveBeenCalled();
    });

    it('never observes again after mount, however many entries are delivered', () => {
      // Kills: an observe() inside the delivered-entry path (a repeated observe loop).
      mount();
      const instance = getInstance()!;
      const observedAtMount = instance.observe.mock.calls.length;

      fire([makeEntry(10, 10)]);
      fire([makeEntry(20, 20)]);

      expect(getInstances()).toHaveLength(2);
      expect(observedAtMount).toBe(1);
      expect(instance.observe).toHaveBeenCalledTimes(observedAtMount);
      expect(instance.unobserve).not.toHaveBeenCalled();
    });

    it('keeps the same observer when only the callback identity changes on a re-render', () => {
      // Kills: `[ref, onResize]` or no dependency list on the observing effect. Every caller passes a fresh
      // inline arrow, so a re-observing effect would re-create the observer (and re-deliver its first
      // notification) on every render of the caller.
      const ref = { current: makeElement() } as RefObject<HTMLElement | null>;
      const { rerender } = renderHook(
        ({ onResize }: { onResize: (size: Pos) => void }) => useResizeObserverRAF(ref, onResize),
        {
          initialProps: { onResize: vi.fn() },
        }
      );
      const first = getInstance()!;

      rerender({ onResize: vi.fn() });
      rerender({ onResize: vi.fn() });

      expect(getInstance()).toBe(first);
      expect(first.disconnect).not.toHaveBeenCalled();
      expect(getInstances()).toHaveLength(2);
      expect(first.observe).toHaveBeenCalledTimes(1);
    });

    it('sets up nothing, and does not throw, when the platform has no ResizeObserver at all', () => {
      // The existing "undefined" case replaces the constructor with a spy, so `typeof ResizeObserver` is still
      // 'function' and its guard is never reached. Kills: removing the `typeof ResizeObserver` guard.
      vi.stubGlobal('ResizeObserver', undefined);
      try {
        const ref = { current: makeElement() } as RefObject<HTMLElement | null>;
        expect(() => renderHook(() => useResizeObserverRAF(ref, vi.fn()))).not.toThrow();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('with a ResizeObserver that follows the specification (PEWORK-570 review)', () => {
    // observe(target, options) on a target the observer ALREADY observes first unobserves it (spec step 1:
    // "If target is in [[observationTargets]] slot, call unobserve()"), so only the LAST box option stays
    // active for one observer. And an observation reports only when ITS box changed. The plain mock above
    // records every observe() call and so cannot tell a replaced observation from a live one.
    type Sizes = { border: [number, number]; content: [number, number] };
    type Observation = { box: 'border-box' | 'content-box'; last: [number, number] | null };
    const live: SpecResizeObserver[] = [];

    class SpecResizeObserver {
      observations = new Map<Element, Observation>();
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        live.push(this);
      }
      observe(target: Element, options?: ResizeObserverOptions) {
        this.observations.delete(target);
        this.observations.set(target, {
          box: options?.box === 'border-box' ? 'border-box' : 'content-box',
          last: null,
        });
      }
      unobserve(target: Element) {
        this.observations.delete(target);
      }
      disconnect() {
        this.observations.clear();
      }
    }

    /** What the engine does after a layout: deliver an entry to every observation whose own box changed. */
    const layout = (target: HTMLElement, sizes: Sizes) => {
      for (const observer of live) {
        const observation = observer.observations.get(target);
        if (!observation) continue;
        const size = observation.box === 'border-box' ? sizes.border : sizes.content;
        if (observation.last && observation.last[0] === size[0] && observation.last[1] === size[1]) continue;
        observation.last = size;
        observer.callback(
          [
            {
              target,
              borderBoxSize: [{ inlineSize: sizes.border[0], blockSize: sizes.border[1] }],
              contentBoxSize: [{ inlineSize: sizes.content[0], blockSize: sizes.content[1] }],
              contentRect: {} as DOMRectReadOnly,
              devicePixelContentBoxSize: [],
            },
          ],
          observer as unknown as ResizeObserver
        );
      }
    };

    const mountObserved = () => {
      live.length = 0;
      vi.spyOn(globalThis, 'ResizeObserver').mockImplementation(SpecResizeObserver as unknown as typeof ResizeObserver);
      const el = makeElement({ left: 5, top: 6, width: 100, height: 100 });
      const ref = { current: el } as RefObject<HTMLElement | null>;
      const onResize = vi.fn();
      renderHook(() => useResizeObserverRAF(ref, onResize));
      layout(el, { border: [100, 100], content: [100, 100] });
      vi.advanceTimersByTime(16);
      onResize.mockClear();
      return { el, onResize };
    };

    it('coalesces both box notifications into one frame with the latest border geometry', () => {
      const { el, onResize } = mountObserved();
      layout(el, { border: [110, 105], content: [95, 95] });
      layout(el, { border: [120, 110], content: [100, 100] });
      vi.advanceTimersByTime(16);
      expect(onResize).toHaveBeenCalledExactlyOnceWith({ x: 5, y: 6, width: 120, height: 110 });
    });

    it('does not notify when neither box changed (the model is not a notify-always stub)', () => {
      const { el, onResize } = mountObserved();

      layout(el, { border: [100, 100], content: [100, 100] });
      vi.advanceTimersByTime(16);

      expect(onResize).not.toHaveBeenCalled();
    });

    // Each observed box needs its own observer.
    it('notifies when only the border box changes: padding or border added to a fixed CONTENT width', () => {
      const { el, onResize } = mountObserved();

      layout(el, { border: [108, 108], content: [100, 100] });
      vi.advanceTimersByTime(16);

      expect(onResize).toHaveBeenCalledTimes(1);
    });

    it('notifies when only the content box changes: a border added inside a fixed BORDER box', () => {
      const { el, onResize } = mountObserved();

      layout(el, { border: [100, 100], content: [92, 92] });
      vi.advanceTimersByTime(16);

      expect(onResize).toHaveBeenCalledTimes(1);
    });
  });
});
