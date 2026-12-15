import { beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  clearRulerMeasurement,
  resetRulerMeasurementForTest,
  setRulerMeasurement,
  syncRulerFrame,
  useRulerMeasurement,
} from '../ruler-measurement-store.ts';
import type { RulerMeasurement } from '../ruler.ts';
import type { RulerFrameIdentity } from '../ruler-measurement-store.ts';

const point = (x: number, y: number) => ({ x, y });

/** A frame identity: document A at the origin unless a test says otherwise. */
const frame = (
  width: number,
  height: number,
  { documentId = 'document-a', x = 0, y = 0 }: Partial<RulerFrameIdentity> = {}
): RulerFrameIdentity => ({ documentId, x, y, width, height });

const MEASUREMENT: RulerMeasurement = {
  start: point(10, 20),
  end: point(110, 70),
  legEnd: point(100, 100),
};

describe('ruler measurement store: setRulerMeasurement', () => {
  beforeEach(() => {
    resetRulerMeasurementForTest();
  });

  it('stores a measurement and notifies listeners', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    expect(result.current).toBeNull();

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });

    rerender();
    expect(result.current).toEqual(MEASUREMENT);
  });

  it('does NOT notify listeners when the same measurement reference is set twice', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);

    const before = result.current;

    // Setting the same reference: the `current === measurement` guard returns early.
    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });

    expect(result.current).toBe(before);
  });

  it('updates when a different measurement reference is set', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    const other: RulerMeasurement = {
      start: point(0, 0),
      end: point(50, 50),
    };

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);

    act(() => {
      setRulerMeasurement(other);
    });
    rerender();
    expect(result.current).toBe(other);
  });

  it('can transition from a measurement to null via setRulerMeasurement(null)', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);

    act(() => {
      setRulerMeasurement(null);
    });
    rerender();
    expect(result.current).toBeNull();
  });

  it('can transition from null to a measurement', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    expect(result.current).toBeNull();

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);
  });
});

describe('ruler measurement store: clearRulerMeasurement', () => {
  beforeEach(() => {
    resetRulerMeasurementForTest();
  });

  it('clears a set measurement to null', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);

    act(() => {
      clearRulerMeasurement();
    });
    rerender();
    expect(result.current).toBeNull();
  });

  it('does not throw when clearing an already-null measurement', () => {
    expect(() => clearRulerMeasurement()).not.toThrow();
  });

  it('produces null that is indistinguishable from NO_MEASUREMENT', () => {
    const { result: nullResult } = renderHook(() => useRulerMeasurement());

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    const { result: setResult } = renderHook(() => useRulerMeasurement());

    act(() => {
      clearRulerMeasurement();
    });

    // After clearing, a new subscriber sees null, same as the initial state.
    expect(nullResult.current).toBeNull();
    expect(setResult.current).toBeNull();
  });
});

describe('ruler measurement store: syncRulerFrame, size', () => {
  beforeEach(() => {
    resetRulerMeasurementForTest();
  });

  it('drops a measurement when the frame size changes', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);

    act(() => {
      syncRulerFrame(frame(800, 600));
    });
    rerender();
    expect(result.current).toBeNull();
  });

  it('does NOT drop a measurement when the frame size is unchanged', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    // Establish the frame size first so that a second call with the same size is a no-op.
    act(() => {
      syncRulerFrame(frame(800, 600));
    });

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);

    // Same frame size string → early return, no emit → measurement preserved.
    act(() => {
      syncRulerFrame(frame(800, 600));
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);
  });

  it('does NOT notify listeners when the frame size is unchanged', () => {
    // Same frame size string → early return, no emit(). This is the throttle path:
    // the tool area fires this on every paint, and it must not re-render subscribers
    // when the document frame is the same.
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    // Establish the frame size first so that a second call with the same size is a no-op.
    act(() => {
      syncRulerFrame(frame(800, 600));
    });

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    const afterSet = result.current;

    act(() => {
      syncRulerFrame(frame(800, 600));
    });
    rerender();

    // No change because the frame size was the same.
    expect(result.current).toBe(afterSet);
  });

  it('does NOT notify when frame size changes but no measurement is set', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    expect(result.current).toBeNull();

    act(() => {
      syncRulerFrame(frame(1920, 1080));
    });
    rerender();

    expect(result.current).toBeNull();
  });

  it('treats width and height as distinct dimensions', () => {
    const { result, rerender } = renderHook(() => useRulerMeasurement());

    // Establish a baseline so this changes width only.
    act(() => {
      syncRulerFrame(frame(0, 0));
    });

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);

    // Only width changes.
    act(() => {
      syncRulerFrame(frame(100, 0));
    });
    rerender();
    expect(result.current).toBeNull();
  });

  it('does not notify subscribers of frame changes before a measurement exists', () => {
    let renderCount = 0;
    const { result } = renderHook(() => {
      renderCount += 1;
      return useRulerMeasurement();
    });
    const initialRenderCount = renderCount;

    act(() => {
      syncRulerFrame(frame(0, 0));
    });

    // The frame size changes, but no measurement exists to invalidate or publish.
    expect(renderCount).toBe(initialRenderCount);
    expect(result.current).toBeNull();
  });
});

describe('ruler measurement store: syncRulerFrame, document and origin (PEWORK-357)', () => {
  beforeEach(() => {
    resetRulerMeasurementForTest();
  });

  /** Establishes `first` as the frame on screen, draws a line on it, then syncs `next` and returns the line left. */
  const lineAfter = (first: RulerFrameIdentity, next: RulerFrameIdentity): RulerMeasurement | null => {
    const { result } = renderHook(() => useRulerMeasurement());
    act(() => {
      syncRulerFrame(first);
    });
    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    expect(result.current).toBe(MEASUREMENT);
    act(() => {
      syncRulerFrame(next);
    });
    return result.current;
  };

  it('drops the line when another document of the SAME size takes the frame', () => {
    expect(lineAfter(frame(800, 600), frame(800, 600, { documentId: 'document-b' }))).toBeNull();
  });

  it('drops the line when only the x origin changes', () => {
    expect(lineAfter(frame(800, 600), frame(800, 600, { x: 12 }))).toBeNull();
    expect(lineAfter(frame(800, 600), frame(800, 600, { x: -12 }))).toBeNull();
  });

  it('drops the line when only the y origin changes', () => {
    expect(lineAfter(frame(800, 600), frame(800, 600, { y: 12 }))).toBeNull();
    expect(lineAfter(frame(800, 600), frame(800, 600, { y: -12 }))).toBeNull();
  });

  it('drops the line when only the width or only the height changes', () => {
    expect(lineAfter(frame(800, 600), frame(801, 600))).toBeNull();
    expect(lineAfter(frame(800, 600), frame(800, 599))).toBeNull();
  });

  it('keeps the line for an identical identity, even through a new object', () => {
    expect(lineAfter(frame(800, 600), frame(800, 600))).toBe(MEASUREMENT);
    expect(
      lineAfter(frame(800, 600, { x: 5, y: 7 }), { documentId: 'document-a', x: 5, y: 7, width: 800, height: 600 })
    ).toBe(MEASUREMENT);
  });

  it('does not wake subscribers when an identical identity is synced again', () => {
    let renders = 0;
    renderHook(() => {
      renders += 1;
      return useRulerMeasurement();
    });
    act(() => {
      syncRulerFrame(frame(800, 600));
      setRulerMeasurement(MEASUREMENT);
    });
    const before = renders;
    act(() => {
      syncRulerFrame(frame(800, 600));
      syncRulerFrame(frame(800, 600));
    });
    expect(renders).toBe(before);
  });

  it('A then B then A: the line from A is gone on B and is not resurrected when A returns', () => {
    const { result } = renderHook(() => useRulerMeasurement());
    act(() => {
      syncRulerFrame(frame(800, 600, { documentId: 'document-a' }));
      setRulerMeasurement(MEASUREMENT);
    });
    act(() => {
      syncRulerFrame(frame(800, 600, { documentId: 'document-b' }));
    });
    expect(result.current).toBeNull();
    act(() => {
      syncRulerFrame(frame(800, 600, { documentId: 'document-a' }));
    });
    expect(result.current).toBeNull();
  });

  it('a fresh line drawn after the clear is kept for as long as the identity stays the same', () => {
    const { result } = renderHook(() => useRulerMeasurement());
    act(() => {
      syncRulerFrame(frame(800, 600));
      setRulerMeasurement(MEASUREMENT);
      syncRulerFrame(frame(800, 600, { documentId: 'document-b' }));
    });
    expect(result.current).toBeNull();
    const fresh: RulerMeasurement = { start: point(1, 2), end: point(30, 40) };
    act(() => {
      setRulerMeasurement(fresh);
      syncRulerFrame(frame(800, 600, { documentId: 'document-b' }));
    });
    expect(result.current).toBe(fresh);
  });

  it('does not run adjacent numbers together: x 1 / y 23 is not x 12 / y 3', () => {
    expect(lineAfter(frame(8, 6, { x: 1, y: 23 }), frame(8, 6, { x: 12, y: 3 }))).toBeNull();
    expect(lineAfter(frame(8, 61), frame(86, 1))).toBeNull();
  });

  it('the first sync drops a line published before it even when that identity is the empty, all-zero one', () => {
    const { result } = renderHook(() => useRulerMeasurement());
    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    act(() => {
      syncRulerFrame(frame(0, 0, { documentId: '' }));
    });
    expect(result.current).toBeNull();
  });

  it('the test reset forgets the identity too, so the next sync of the same one is a first sync again', () => {
    const { result } = renderHook(() => useRulerMeasurement());
    act(() => {
      syncRulerFrame(frame(800, 600));
    });
    resetRulerMeasurementForTest();
    const again = renderHook(() => useRulerMeasurement());
    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    expect(again.result.current).toBe(MEASUREMENT);
    act(() => {
      syncRulerFrame(frame(800, 600));
    });
    expect(again.result.current).toBeNull();
    expect(result.current).toBeNull();
  });

  it('the first identity ever synced drops a line that was published before any identity was known', () => {
    const { result } = renderHook(() => useRulerMeasurement());
    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    act(() => {
      syncRulerFrame(frame(800, 600));
    });
    expect(result.current).toBeNull();
  });
});

describe('ruler measurement store: resetRulerMeasurementForTest', () => {
  it('clears all module state so tests start from a known baseline', () => {
    const { result } = renderHook(() => useRulerMeasurement());

    act(() => {
      setRulerMeasurement(MEASUREMENT);
      syncRulerFrame(frame(1920, 1080));
    });

    resetRulerMeasurementForTest();

    expect(result.current).toBeNull();
  });

  it('restores the initial null state after setting a measurement', () => {
    resetRulerMeasurementForTest();

    const { result, rerender } = renderHook(() => useRulerMeasurement());
    expect(result.current).toBeNull();

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    rerender();
    expect(result.current).toBe(MEASUREMENT);

    resetRulerMeasurementForTest();
    rerender();
    expect(result.current).toBeNull();
  });
});

describe('ruler measurement store: useRulerMeasurement hook', () => {
  beforeEach(() => {
    resetRulerMeasurementForTest();
  });

  it('returns null initially', () => {
    const { result } = renderHook(() => useRulerMeasurement());
    expect(result.current).toBeNull();
  });

  it('re-renders with new value when setRulerMeasurement is called', () => {
    const { result } = renderHook(() => useRulerMeasurement());

    expect(result.current).toBeNull();

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });

    expect(result.current).toEqual(MEASUREMENT);
    expect(result.current).toBe(MEASUREMENT);
  });

  it('re-renders with null when clearRulerMeasurement is called', () => {
    const { result } = renderHook(() => useRulerMeasurement());

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    expect(result.current).toEqual(MEASUREMENT);

    act(() => {
      clearRulerMeasurement();
    });

    expect(result.current).toBeNull();
  });

  it('reflects frame-size drops to the hook', () => {
    const { result } = renderHook(() => useRulerMeasurement());

    act(() => {
      setRulerMeasurement(MEASUREMENT);
    });
    expect(result.current).toEqual(MEASUREMENT);

    act(() => {
      syncRulerFrame(frame(1024, 768));
    });

    expect(result.current).toBeNull();
  });
});
