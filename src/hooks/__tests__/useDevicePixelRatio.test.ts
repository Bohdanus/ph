import { StrictMode, createElement, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentDevicePixelRatio, useDevicePixelRatio } from '../useDevicePixelRatio.ts';

function withDpr<T>(value: number, body: () => T): T {
  const original = window.devicePixelRatio;
  Object.defineProperty(window, 'devicePixelRatio', { value, configurable: true });
  try {
    return body();
  } finally {
    Object.defineProperty(window, 'devicePixelRatio', { value: original, configurable: true });
  }
}

function createMatchMediaMock() {
  const listeners = new Set<() => void>();
  const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(
    () =>
      ({
        matches: true,
        media: '',
        onchange: null,
        addEventListener: (_t: string, l: () => void) => listeners.add(l),
        removeEventListener: (_t: string, l: () => void) => listeners.delete(l),
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList
  );
  return { listeners, matchMedia };
}

describe('currentDevicePixelRatio', () => {
  it('reads the ratio the compositor uses', () => {
    withDpr(2, () => expect(currentDevicePixelRatio()).toBe(2));
  });

  /**
   * A backing store of zero is not a small canvas, it is a 300x150 one: the HTML spec replaces a
   * zero or negative dimension with the default. So a 0 or NaN ratio has to fall back to 1, which
   * reproduces a 1:1 canvas rather than a surprise-sized one.
   */
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('falls back to 1 for %s', (bad) => {
    withDpr(bad, () => expect(currentDevicePixelRatio()).toBe(1));
  });

  it('reports 1 when there is no window', () => {
    expect(currentDevicePixelRatio()).toBeGreaterThan(0);
  });
});

describe('useDevicePixelRatio', () => {
  afterEach(() => vi.restoreAllMocks());

  it('re-renders with a new ratio when the window moves to a display with a different one', () => {
    // The `(resolution: Ndppx)` query captured at mount stops matching the moment the ratio moves,
    // so a hook that only listened to that one would fire once and never again. The test drives the
    // notification and then changes the value the next listener would be re-subscribed against.
    const listeners = new Set<() => void>();
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(
      () =>
        ({
          matches: true,
          media: '',
          onchange: null,
          addEventListener: (_t: string, l: () => void) => listeners.add(l),
          removeEventListener: (_t: string, l: () => void) => listeners.delete(l),
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        }) as unknown as MediaQueryList
    );

    withDpr(1, () => {
      const { result } = renderHook(() => useDevicePixelRatio());
      expect(result.current).toBe(1);
      const queriesAtMount = matchMedia.mock.calls.length;

      Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
      // Snapshot first: `onChange` re-subscribes itself onto the same Set, and `Set.forEach`
      // visits entries added during iteration, so iterating the live Set would re-enter forever.
      act(() => {
        [...listeners].forEach((l) => l());
      });

      expect(result.current).toBe(2);
      // A second query was opened against the NEW ratio; without the re-subscribe the next change
      // would be invisible.
      expect(matchMedia.mock.calls.length).toBe(queriesAtMount + 1);
      expect(matchMedia.mock.calls.at(-1)?.[0]).toBe('(resolution: 2dppx)');
    });
  });
});

describe('useDevicePixelRatio edge cases', () => {
  afterEach(() => vi.restoreAllMocks());

  it('falls back to 1 at mount when devicePixelRatio is NaN', () => {
    createMatchMediaMock();
    withDpr(Number.NaN, () => {
      const { result } = renderHook(() => useDevicePixelRatio());
      expect(result.current).toBe(1);
    });
  });

  it('falls back to 1 at mount when devicePixelRatio is zero', () => {
    createMatchMediaMock();
    withDpr(0, () => {
      const { result } = renderHook(() => useDevicePixelRatio());
      expect(result.current).toBe(1);
    });
  });

  it('tracks a move through a non-finite ratio back to a finite one', () => {
    const { listeners, matchMedia } = createMatchMediaMock();
    withDpr(2, () => {
      const { result } = renderHook(() => useDevicePixelRatio());
      expect(result.current).toBe(2);
      const queriesAtMount = matchMedia.mock.calls.length;

      Object.defineProperty(window, 'devicePixelRatio', { value: Number.NaN, configurable: true });
      act(() => {
        [...listeners].forEach((l) => l());
      });
      expect(result.current).toBe(1);

      Object.defineProperty(window, 'devicePixelRatio', { value: 3, configurable: true });
      act(() => {
        [...listeners].forEach((l) => l());
      });
      expect(result.current).toBe(3);
      expect(matchMedia.mock.calls.length).toBe(queriesAtMount + 2);
    });
  });

  it('updates when a plain resize event fires', () => {
    createMatchMediaMock();
    withDpr(1, () => {
      const { result } = renderHook(() => useDevicePixelRatio());
      Object.defineProperty(window, 'devicePixelRatio', { value: 2, configurable: true });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(result.current).toBe(2);
    });
  });

  it('re-subscribes with a finite resolution query after a non-finite change', () => {
    const { listeners, matchMedia } = createMatchMediaMock();
    withDpr(1, () => {
      renderHook(() => useDevicePixelRatio());
      Object.defineProperty(window, 'devicePixelRatio', { value: Number.NaN, configurable: true });
      act(() => {
        [...listeners].forEach((l) => l());
      });
      const lastQuery = matchMedia.mock.calls.at(-1)?.[0];
      expect(lastQuery).toBe('(resolution: 1dppx)');
    });
  });
});

/**
 * A matchMedia double that keeps every query it handed out, so a test can see which listeners are
 * live and fire only the ones a real browser would (a `(resolution: Ndppx)` query changes when the
 * ratio stops matching N).
 */
function createQueryRegistry() {
  const queries: { media: string; listeners: Set<() => void> }[] = [];
  const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((media: string) => {
    const entry = { media, listeners: new Set<() => void>() };
    queries.push(entry);
    return {
      matches: true,
      media,
      onchange: null,
      addEventListener: (_t: string, l: () => void) => entry.listeners.add(l),
      removeEventListener: (_t: string, l: () => void) => entry.listeners.delete(l),
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as unknown as MediaQueryList;
  });
  const live = () => queries.filter((q) => q.listeners.size > 0);
  const fireLive = () => {
    for (const q of live()) [...q.listeners].forEach((l) => l());
  };
  return { queries, matchMedia, live, fireLive };
}

const setDpr = (value: number) => Object.defineProperty(window, 'devicePixelRatio', { value, configurable: true });

describe('useDevicePixelRatio reconciliation', () => {
  const original = window.devicePixelRatio;
  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, 'devicePixelRatio', { value: original, configurable: true });
  });

  it('settles on the current ratio when it changed between the first render and the subscription', () => {
    // The ratio is 1 while the hook renders and becomes 2 the moment the subscription opens its query;
    // that query is built for the old value, so nothing would ever announce the change.
    const { matchMedia, live } = createQueryRegistry();
    const open = matchMedia.getMockImplementation()!;
    matchMedia.mockImplementation((media: string) => {
      const query = open(media);
      setDpr(2);
      return query;
    });
    setDpr(1);
    const { result } = renderHook(() => useDevicePixelRatio());
    expect(result.current).toBe(2);
    // ...and the live query was moved to the new ratio too, or a later 2 -> 3 move would go unannounced.
    expect(live().map((q) => q.media)).toEqual(['(resolution: 2dppx)']);
  });

  it('subscribes with the sanitised ratio for state and query alike', () => {
    const { queries } = createQueryRegistry();
    setDpr(Number.NaN);
    const { result } = renderHook(() => useDevicePixelRatio());
    expect(result.current).toBe(1);
    expect(queries.map((q) => q.media)).toEqual(['(resolution: 1dppx)']);
  });

  it('follows successive changes 2 -> 1.25 -> 3, each re-subscribed against its own ratio', () => {
    const { queries, live, fireLive } = createQueryRegistry();
    setDpr(2);
    const { result } = renderHook(() => useDevicePixelRatio());
    setDpr(1.25);
    act(() => fireLive());
    expect(result.current).toBe(1.25);
    setDpr(3);
    act(() => fireLive());
    expect(result.current).toBe(3);
    expect(queries.map((q) => q.media)).toEqual([
      '(resolution: 2dppx)',
      '(resolution: 1.25dppx)',
      '(resolution: 3dppx)',
    ]);
    // Only the newest query is still listening: the earlier ones were released, not stacked up.
    expect(live().map((q) => q.media)).toEqual(['(resolution: 3dppx)']);
  });

  it('updates on a plain resize event and re-subscribes against the new ratio', () => {
    const { queries, live } = createQueryRegistry();
    setDpr(1);
    const { result } = renderHook(() => useDevicePixelRatio());
    setDpr(2);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toBe(2);
    expect(queries.at(-1)?.media).toBe('(resolution: 2dppx)');
    expect(live().map((q) => q.media)).toEqual(['(resolution: 2dppx)']);
  });

  it('still follows a resize when matchMedia is not available', () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', { value: undefined, configurable: true, writable: true });
    try {
      setDpr(1);
      const { result } = renderHook(() => useDevicePixelRatio());
      setDpr(2);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(result.current).toBe(2);
    } finally {
      Object.defineProperty(window, 'matchMedia', { value: originalMatchMedia, configurable: true, writable: true });
    }
  });

  it('falls back to 1 on an invalid ratio and recovers on the next valid one', () => {
    const { queries, fireLive } = createQueryRegistry();
    setDpr(2);
    const { result } = renderHook(() => useDevicePixelRatio());
    setDpr(Number.NaN);
    act(() => fireLive());
    expect(result.current).toBe(1);
    expect(queries.at(-1)?.media).toBe('(resolution: 1dppx)');
    setDpr(2.5);
    act(() => fireLive());
    expect(result.current).toBe(2.5);
    expect(queries.at(-1)?.media).toBe('(resolution: 2.5dppx)');
  });

  it('does not re-render or re-subscribe for a resize that leaves the ratio unchanged', () => {
    const { queries } = createQueryRegistry();
    setDpr(2);
    let renders = 0;
    renderHook(() => {
      renders += 1;
      return useDevicePixelRatio();
    });
    const rendersAtMount = renders;
    const queriesAtMount = queries.length;
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(renders).toBe(rendersAtMount);
    expect(queries.length).toBe(queriesAtMount);
  });

  it('releases every listener on unmount, so later changes reach nothing', () => {
    const { live, fireLive } = createQueryRegistry();
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    setDpr(1);
    const { unmount } = renderHook(() => useDevicePixelRatio());
    const added = addSpy.mock.calls.filter(([type]) => type === 'resize').length;
    expect(added).toBeGreaterThan(0);
    unmount();
    expect(live()).toHaveLength(0);
    expect(removeSpy.mock.calls.filter(([type]) => type === 'resize')).toHaveLength(added);
    setDpr(3);
    expect(() => act(() => fireLive())).not.toThrow();
  });

  it('keeps one live subscription per mount under StrictMode, including after a change', () => {
    const { live, fireLive } = createQueryRegistry();
    const wrapper = ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children);
    setDpr(1);
    const { result } = renderHook(() => useDevicePixelRatio(), { wrapper });
    expect(live()).toHaveLength(1);
    setDpr(2);
    act(() => fireLive());
    expect(result.current).toBe(2);
    expect(live().map((q) => q.media)).toEqual(['(resolution: 2dppx)']);
  });
});
