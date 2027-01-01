import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Layer } from '../../contexts/layer-types.ts';
import { DASH_LENGTH, SPEED, useMarchingAnts } from '../useAnts.ts';
import { createMockCanvasContext } from '../../test/setup.ts';

function createRafMocks() {
  const frames: Map<number, FrameRequestCallback> = new Map();
  let nextId = 1;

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

describe('useMarchingAnts', () => {
  let rafMocks: ReturnType<typeof createRafMocks>;
  let origRaf: typeof requestAnimationFrame;
  let origCancel: typeof cancelAnimationFrame;

  beforeEach(() => {
    origRaf = globalThis.requestAnimationFrame;
    origCancel = globalThis.cancelAnimationFrame;

    rafMocks = createRafMocks();
    globalThis.requestAnimationFrame = rafMocks.requestAnimationFrame;
    globalThis.cancelAnimationFrame = rafMocks.cancelAnimationFrame;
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

  // The default backing ratio is fine enough to draw the exact chrome at the zooms used here.
  function setup(scale?: number, viewZoomRef?: { current: number }, backingRatio = 8) {
    const canvas = document.createElement('canvas');
    canvas.setAttribute('data-hidpi-ratio', String(backingRatio));
    const ctx = createMockCanvasContext(canvas);
    vi.spyOn(canvas, 'getContext').mockReturnValue(ctx);
    const overlayRef = { current: canvas as HTMLCanvasElement | null };
    const containerRef = { current: document.createElement('div') };
    const scaleRef = scale === undefined ? undefined : { current: scale };
    const hook = renderHook(() => useMarchingAnts({ overlayRef, containerRef, scaleRef, viewZoomRef }));
    return { ...hook, ctx, overlayRef, containerRef, scaleRef };
  }

  it.each([false, true])('clears a detached Move overlay (painted: %s)', (painted) => {
    const { result, ctx, overlayRef, containerRef } = setup(1);
    const overlay = overlayRef.current;
    const layer = createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } });
    act(() => result.current.draw(layer));
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(true);
    if (painted) frame();
    overlayRef.current = null;
    frame();
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    expect(rafMocks.frames.size).toBe(0);
    if (painted) expect(ctx.clearRect).toHaveBeenLastCalledWith(9, 19, 32, 42);

    overlayRef.current = overlay;
    act(() => result.current.draw(layer));
    frame();
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(true);
    expect(rafMocks.frames.size).toBe(1);
  });

  it('keeps what a failed clear left painted until a later clear succeeds', () => {
    const { result, ctx, containerRef } = setup(1);
    const first = createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } });
    const elsewhere = createMockLayer({ pos: { x: 100, y: 20, width: 30, height: 40 } });
    const error = new Error('injected clear failure');
    act(() => result.current.draw(first));
    frame();
    // The next frame erases the last one before painting again, and that clear fails, and so does the retry the stop of
    // the frame makes.
    vi.mocked(ctx.clearRect)
      .mockImplementationOnce(() => {
        throw error;
      })
      .mockImplementationOnce(() => {
        throw new Error('the stop failed too');
      });
    expect(frame).toThrow(error);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    expect(rafMocks.frames.size).toBe(0);

    // A fresh hover on a disjoint rectangle still has the old one cleared, with the same bounds, before it is painted.
    vi.mocked(ctx.clearRect).mockClear();
    act(() => result.current.draw(elsewhere));
    frame();
    expect(vi.mocked(ctx.clearRect).mock.calls[0]).toEqual([9, 19, 32, 42]);
    expect(rafMocks.frames.size).toBe(1);
    // That one old rectangle is cleared once: a later clear is of the new one only.
    vi.mocked(ctx.clearRect).mockClear();
    act(() => result.current.clear());
    expect(vi.mocked(ctx.clearRect).mock.calls).toEqual([[99, 19, 32, 42]]);
  });

  it('retries a failed clear inside the frame that stopped, so one failure leaves nothing painted', () => {
    const { result, ctx } = setup(1);
    const layer = createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } });
    const error = new Error('injected clear failure');
    act(() => result.current.draw(layer));
    frame();
    vi.mocked(ctx.clearRect).mockClear();
    vi.mocked(ctx.clearRect).mockImplementationOnce(() => {
      throw error;
    });
    expect(frame).toThrow(error);
    expect(vi.mocked(ctx.clearRect).mock.calls).toEqual([
      [9, 19, 32, 42],
      [9, 19, 32, 42],
    ]);
    expect(rafMocks.frames.size).toBe(0);
  });

  it('does not queue frames forever when the clear keeps failing', () => {
    const { result, ctx } = setup(1);
    const layer = createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } });
    const error = new Error('injected clear failure');
    act(() => result.current.draw(layer));
    frame();
    vi.mocked(ctx.clearRect).mockImplementation(() => {
      throw error;
    });
    expect(frame).toThrow(error);
    expect(rafMocks.frames.size).toBe(0);
    act(() => result.current.draw(layer));
    expect(frame).toThrow(error);
    expect(rafMocks.frames.size).toBe(0);

    vi.mocked(ctx.clearRect).mockImplementation(() => {});
    act(() => result.current.draw(layer));
    frame();
    expect(rafMocks.frames.size).toBe(1);
  });

  it('does not fail the pointer handler, the cleanup or a hover when the clear it makes keeps failing', () => {
    const { result, ctx, unmount } = setup(1);
    const layer = createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } });
    act(() => result.current.draw(layer));
    frame();
    vi.mocked(ctx.clearRect).mockImplementation(() => {
      throw new Error('injected clear failure');
    });
    expect(() => act(() => result.current.clear())).not.toThrow();
    expect(() =>
      act(() => result.current.draw(createMockLayer({ pos: { x: 0, y: 0, width: 0, height: 0 } })))
    ).not.toThrow();
    // The old rectangle is still recorded, and the next hover whose clear works clears it first.
    vi.mocked(ctx.clearRect).mockClear();
    vi.mocked(ctx.clearRect).mockImplementation(() => {});
    act(() => result.current.draw(layer));
    frame();
    expect(vi.mocked(ctx.clearRect).mock.calls[0]).toEqual([9, 19, 32, 42]);
    vi.mocked(ctx.clearRect).mockImplementation(() => {
      throw new Error('injected clear failure');
    });
    expect(() => unmount()).not.toThrow();
  });

  it('gives up a record whose clear keeps failing, so a later hover paints again', () => {
    const { result, ctx } = setup(1);
    const layer = createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } });
    act(() => result.current.draw(layer));
    frame();
    vi.mocked(ctx.clearRect).mockImplementation(() => {
      throw new Error('injected clear failure');
    });
    for (let hover = 1; hover <= 2; hover += 1) {
      act(() => result.current.draw(layer));
      expect(frame).toThrow('injected clear failure');
      expect(rafMocks.frames.size).toBe(0);
    }
    // Three clears have failed by now: the record is dropped, and this hover paints without having to clear it first.
    act(() => result.current.draw(layer));
    frame();
    expect(rafMocks.frames.size).toBe(1);
  });

  it.each([
    { name: 'lost', lost: () => true, ends: true },
    { name: 'not lost', lost: () => false, ends: false },
    { name: 'absent', lost: undefined, ends: false },
  ])('ends the outline when a kept context reports it is lost ($name)', ({ lost, ends }) => {
    const { result, ctx, containerRef } = setup(1);
    const layer = createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } });
    act(() => result.current.draw(layer));
    frame();
    (ctx as unknown as { isContextLost?: () => boolean }).isContextLost = lost;
    frame();
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(!ends);
    expect(rafMocks.frames.size).toBe(ends ? 0 : 1);
    if (ends) {
      // Once it is restored the next hover paints again.
      (ctx as unknown as { isContextLost?: () => boolean }).isContextLost = () => false;
      act(() => result.current.draw(layer));
      frame();
      expect(rafMocks.frames.size).toBe(1);
    }
  });

  it.each([0, NaN, Infinity, Number.MIN_VALUE, 2e-308, Number.MAX_VALUE])(
    'ends a painted Move outline when scale becomes %s',
    (invalid) => {
      const zoom = { current: 2 };
      const { result, ctx, containerRef, scaleRef } = setup(1, zoom);
      const layer = createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } });
      act(() => result.current.draw(layer));
      frame();
      scaleRef!.current = invalid;
      frame();
      expect(ctx.setLineDash).toHaveBeenCalledTimes(1);
      expect(ctx.clearRect).toHaveBeenLastCalledWith(9.5, 19.5, 31, 41);
      expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
      expect(rafMocks.frames.size).toBe(0);
      scaleRef!.current = 1;
      act(() => result.current.draw(layer));
      frame();
      expect(ctx.setLineDash).toHaveBeenLastCalledWith([3, 3]);
      expect(rafMocks.frames.size).toBe(1);
    }
  );

  it('refuses overflowing erase bounds before drawing', () => {
    const { result, ctx, containerRef } = setup(1e-305);
    const layer = createMockLayer({ pos: { x: 0, y: 0, width: Number.MAX_VALUE, height: 40 } });
    act(() => result.current.draw(layer));
    frame();
    expect(ctx.strokeRect).not.toHaveBeenCalled();
    expect(ctx.clearRect).not.toHaveBeenCalled();
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    expect(rafMocks.frames.size).toBe(0);
  });

  it.each(['context', 'draw'] as const)('clears the failed %s frame and can draw again', (failure) => {
    const { result, ctx, overlayRef, containerRef, unmount } = setup(1);
    const layer = createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } });
    const error = new Error('injected canvas failure');
    act(() => result.current.draw(layer));
    frame();
    if (failure === 'draw') {
      vi.mocked(ctx.strokeRect).mockImplementationOnce(() => {
        throw error;
      });
    } else {
      vi.mocked(overlayRef.current!.getContext).mockImplementationOnce(() => {
        throw error;
      });
    }
    expect(frame).toThrow(error);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    expect(rafMocks.frames.size).toBe(0);
    expect(ctx.restore).toHaveBeenCalledTimes(failure === 'draw' ? 2 : 1);
    expect(ctx.clearRect).toHaveBeenLastCalledWith(9, 19, 32, 42);

    act(() => result.current.draw(layer));
    frame();
    expect(rafMocks.frames.size).toBe(1);
    unmount();
    expect(rafMocks.frames.size).toBe(0);
  });

  /**
   * The ants are drawn into a DOCUMENT-sized overlay that CSS displays with `object-contain`, so
   * the context draws in document px. `DASH_LENGTH` and friends are CSS px, which means they are
   * only the right size at scale 1 — below it the outline is sub-pixel and smears, and the crawl
   * rate slows down with it. This is the whole of defect D3: the marquee in `useRect` has always
   * divided by the contain fit (`2 / scale`), and these two painters did not.
   */
  it('divides its dash, gap and line width by the contain scale', () => {
    const { result, ctx } = setup(0.5);
    act(() =>
      result.current.drawPoints([
        { x: 10, y: 20 },
        { x: 40, y: 25 },
      ])
    );
    frame();

    // At scale 0.5 the document is drawn at half size, so a 6 CSS px dash is 12 document px.
    expect(ctx.setLineDash).toHaveBeenCalledWith([12, 12]);
    expect(ctx.lineWidth).toBe(2);
  });

  it.each([0.5, 1, 2])('uses contain fit and %sx view zoom for the outline and crawl', (zoom) => {
    const { result, ctx, unmount } = setup(0.5, { current: zoom });
    const offsets: number[] = [];
    vi.mocked(ctx.stroke).mockImplementation(() => offsets.push(ctx.lineDashOffset));
    act(() =>
      result.current.drawPoints([
        { x: 10, y: 20 },
        { x: 40, y: 50 },
      ])
    );
    frame();
    frame();
    const scale = 0.5 * zoom;
    expect(ctx.setLineDash).toHaveBeenLastCalledWith([6 / scale, 6 / scale]);
    expect(ctx.lineWidth).toBe(1 / scale);
    expect(offsets).toEqual([0, 6 / scale, -SPEED / scale, 6 / scale - SPEED / scale]);
    expect(ctx.clearRect).toHaveBeenCalledWith(10 - 1 / scale, 20 - 1 / scale, 30 + 2 / scale, 30 + 2 / scale);
    unmount();
  });

  it('reads live zoom on the next frame and erases with the previously painted width', () => {
    const viewZoomRef = { current: 1 };
    const { result, ctx, unmount } = setup(0.5, viewZoomRef);
    act(() =>
      result.current.drawPoints([
        { x: 10, y: 20 },
        { x: 40, y: 50 },
      ])
    );
    frame();
    expect(ctx.lineWidth).toBe(2);
    viewZoomRef.current = 2;
    frame();
    expect(ctx.clearRect).toHaveBeenCalledWith(8, 18, 34, 34);
    expect(ctx.lineWidth).toBe(1);
    expect(ctx.setLineDash).toHaveBeenLastCalledWith([6, 6]);
    unmount();
  });

  // A canvas holds `ratio` pixels per document px, so one of them is `fit * zoom / ratio` CSS px on screen.
  it.each([
    // fit, zoom, ratio -> stroke and dash in document px
    [1, 4, 1, 1, 2],
    [1, 4, 2, 0.5, 1.5],
    [0.5, 4, 1, 1, 3],
    [12, 4, 1, 1 / 12, 0.5],
    [12, 1, 1, 1 / 12, 0.5],
    [1, 0.25, 1, 4, 24],
  ])(
    'does not let view zoom thin the outline past the canvas (fit %s, zoom %s, ratio %s)',
    (fit, zoom, ratio, width, dash) => {
      const { result, ctx, unmount } = setup(fit, { current: zoom }, ratio);
      act(() => result.current.draw(createMockLayer({ pos: { x: 10, y: 20, width: 30, height: 40 } })));

      frame();

      expect(ctx.lineWidth).toBeCloseTo(width, 12);
      expect(ctx.setLineDash).toHaveBeenLastCalledWith([dash, dash]);
      unmount();
    }
  );

  it.each([0, -1, NaN, Infinity])('falls back to fit for invalid zoom %s', (zoom) => {
    const { result, ctx, unmount } = setup(0.5, { current: zoom });
    act(() =>
      result.current.drawPoints([
        { x: 10, y: 20 },
        { x: 40, y: 50 },
      ])
    );
    frame();
    expect(ctx.lineWidth).toBe(2);
    expect(ctx.setLineDash).toHaveBeenLastCalledWith([12, 12]);
    unmount();
  });

  it('keeps the crawl rate a screen speed, so the ants do not slow down when zoomed out', () => {
    const scaled = setup(0.5);
    const offsets: number[] = [];
    vi.mocked(scaled.ctx.stroke).mockImplementation(() => offsets.push(scaled.ctx.lineDashOffset));
    act(() =>
      scaled.result.current.drawPoints([
        { x: 10, y: 20 },
        { x: 40, y: 25 },
      ])
    );
    frame();
    frame();

    // `SPEED` is a CSS px per frame, so at scale 0.5 it is twice as many document px; the
    // black/white half-shift is the whole dash (12), not the undivided 6. Written against the
    // constant rather than its value on purpose: a rate change must not be a number here that
    // silently stops being the rate.
    expect(offsets).toEqual([0, 12, -SPEED / 0.5, 12 - SPEED / 0.5]);
  });

  it('pads the erase by the scaled line width, so the clear covers what was stroked', () => {
    const { result, ctx } = setup(0.5);
    // The same three points as the scale-1 test above, so the bounds are identical (10,20,30x30)
    // and the only difference between the two clearRects is the padding.
    act(() =>
      result.current.drawPoints([
        { x: 10, y: 20 },
        { x: 40, y: 25 },
        { x: 15, y: 50 },
      ])
    );
    frame();
    // The first frame paints and records what it painted; the erase runs at the top of the next
    // one, so a second frame is what actually issues the clearRect.
    frame();

    // The undivided version clears (9, 19, 32, 32); at scale 0.5 the 2px line needs 2px of padding.
    expect(ctx.clearRect).toHaveBeenCalledWith(8, 18, 34, 34);
  });

  it('closes arbitrary contours and animates both strokes without changing the cursor', () => {
    const { result, ctx, containerRef } = setup();
    const offsets: number[] = [];
    vi.mocked(ctx.stroke).mockImplementation(() => {
      offsets.push(ctx.lineDashOffset);
    });
    act(() =>
      result.current.drawPoints([
        { x: 10, y: 20 },
        { x: 40, y: 25 },
        { x: 15, y: 50 },
      ])
    );
    frame();
    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(path.moveTo).toHaveBeenCalledWith(10, 20);
    expect(path.lineTo).toHaveBeenCalledWith(40, 25);
    expect(path.lineTo).toHaveBeenCalledWith(15, 50);
    expect(path.closePath).toHaveBeenCalledOnce();
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    frame();
    expect(offsets).toEqual([0, DASH_LENGTH, -SPEED, DASH_LENGTH - SPEED]);
    expect(ctx.clearRect).toHaveBeenCalledWith(9, 19, 32, 32);
    expect(ctx.save).toHaveBeenCalled();
    expect(ctx.restore).toHaveBeenCalled();
  });

  it('supports open drafts and clears old geometry when replaced by a custom path', () => {
    const { result, ctx } = setup();
    act(() =>
      result.current.drawPoints(
        [
          { x: 0, y: 0 },
          { x: 10, y: 20 },
        ],
        false
      )
    );
    frame();
    const draft = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(draft.closePath).not.toHaveBeenCalled();
    const custom = new Path2D();
    act(() => result.current.drawPath(custom, { x: 100, y: 100, width: 30, height: 40 }));
    expect(rafMocks.frames.size).toBe(1);
    frame();
    expect(ctx.clearRect).toHaveBeenCalledWith(-1, -1, 12, 22);
    expect(ctx.stroke).toHaveBeenLastCalledWith(custom);
    act(() => result.current.clear());
    expect(ctx.clearRect).toHaveBeenLastCalledWith(99, 99, 32, 42);
    expect(rafMocks.frames.size).toBe(0);
  });

  it('preserves layer rectangles and cancels even before the first frame', () => {
    const { result, ctx, containerRef } = setup();
    const layer = { pos: { x: 1, y: 2, width: 30, height: 40 } } as Layer;
    act(() => result.current.draw(layer));
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(true);
    act(() => result.current.clear());
    expect(rafMocks.frames.size).toBe(0);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    act(() => result.current.draw(layer, { x: 20 }));
    frame();
    expect(ctx.strokeRect).toHaveBeenLastCalledWith(20, 2, 30, 40);
    act(() => result.current.drawPoints([]));
    expect(rafMocks.frames.size).toBe(0);
    expect(ctx.clearRect).toHaveBeenLastCalledWith(19, 1, 32, 42);
  });

  it('cleans up a painted canvas even after its ref is detached', () => {
    const { result, ctx, overlayRef, unmount } = setup();
    act(() =>
      result.current.drawPoints([
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ])
    );
    frame();
    overlayRef.current = null;
    unmount();
    expect(rafMocks.frames.size).toBe(0);
    expect(ctx.clearRect).toHaveBeenLastCalledWith(-1, -1, 12, 12);
  });

  it('can mount without a canvas or container', () => {
    const { result, unmount } = renderHook(() => useMarchingAnts({ overlayRef: { current: null } }));
    act(() =>
      result.current.drawPoints([
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ])
    );
    frame();
    expect(rafMocks.frames.size).toBe(0);
    unmount();
  });

  it('strokes at full opacity when the shared overlay was left at a tool alpha', () => {
    const { result, ctx } = setup();
    const alphaAtStroke: number[] = [];
    vi.mocked(ctx.stroke).mockImplementation(() => {
      alphaAtStroke.push(ctx.globalAlpha);
    });
    ctx.globalAlpha = 0.2;

    act(() =>
      result.current.drawPoints([
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ])
    );
    frame();

    expect(alphaAtStroke).toEqual([1, 1]);
  });

  it.each([NaN, Infinity, -Infinity])('abandons non-finite point coordinates %s without drawing', (x) => {
    const { result, ctx } = setup();
    act(() =>
      result.current.drawPoints([
        { x, y: 20 },
        { x: 40, y: 25 },
      ])
    );
    expect(rafMocks.frames.size).toBe(0);
    frame();
    expect(ctx.stroke).not.toHaveBeenCalled();
    expect(ctx.clearRect).not.toHaveBeenCalled();
  });

  it('abandons an outline with identical endpoints', () => {
    const { result, ctx } = setup();
    act(() =>
      result.current.drawPoints([
        { x: 10, y: 20 },
        { x: 10, y: 20 },
      ])
    );
    expect(rafMocks.frames.size).toBe(0);
    frame();
    expect(ctx.stroke).not.toHaveBeenCalled();
    expect(ctx.clearRect).not.toHaveBeenCalled();
  });

  it.each([
    { x: NaN },
    { y: Infinity },
    { width: 0 },
    { height: 0 },
    { width: -1 },
    { x: Number.MAX_VALUE, width: Number.MAX_VALUE },
    { y: Number.MAX_VALUE, height: Number.MAX_VALUE },
  ])('clears a painted hover when replaced by invalid rectangle %j and allows recovery', (patch) => {
    const { result, ctx, containerRef } = setup();
    const layer = { pos: { x: 1, y: 2, width: 30, height: 40 } } as Layer;
    act(() => result.current.draw(layer));
    frame();
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(true);
    act(() => result.current.draw(layer, patch));
    expect(rafMocks.frames.size).toBe(0);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 1, 32, 42);
    frame();
    expect(ctx.strokeRect).toHaveBeenCalledTimes(2);
    act(() => result.current.draw(layer, { x: 20 }));
    frame();
    expect(ctx.strokeRect).toHaveBeenLastCalledWith(20, 2, 30, 40);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(true);
    expect(rafMocks.frames.size).toBe(1);
  });

  it.each([
    { x: 40, y: 20 },
    { x: 10, y: 50 },
  ])('retains a nonzero open line ending at %j', (end) => {
    const { result, ctx } = setup();
    act(() => result.current.drawPoints([{ x: 10, y: 20 }, end], false));
    frame();
    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(path.lineTo).toHaveBeenCalledWith(end.x, end.y);
    expect(path.closePath).not.toHaveBeenCalled();
    expect(rafMocks.frames.size).toBe(1);
  });

  it('preserves a finite rotated hover and clears it when transformed corners become non-finite', () => {
    const { result, ctx, containerRef } = setup();
    const layer = createMockLayer({
      pos: { x: 1, y: 2, width: 30, height: 40 },
      operations: [
        {
          id: 'affine',
          kind: 'affine-transform',
          enabled: true,
          transform: { a: 0, b: 1, c: -1, d: 0, e: 0, f: 0 },
        },
      ],
    });
    act(() => result.current.draw(layer));
    frame();
    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(path.moveTo).toHaveBeenCalledWith(1, 2);
    expect(path.lineTo).toHaveBeenCalledWith(-39, 32);
    expect(path.closePath).toHaveBeenCalledOnce();
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(true);
    const invalid = createMockLayer({
      ...layer,
      operations: [
        {
          id: 'affine',
          kind: 'affine-transform',
          enabled: true,
          transform: { a: 0, b: 1, c: -1, d: 0, e: Infinity, f: 0 },
        },
      ],
    });
    act(() => result.current.draw(invalid));
    expect(rafMocks.frames.size).toBe(0);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    expect(ctx.clearRect).toHaveBeenLastCalledWith(-40, 1, 42, 32);
    expect(ctx.stroke).toHaveBeenCalledTimes(2);
  });

  it('rejects a collapsed transformed rectangle even when its bounding box has positive area', () => {
    const { result, ctx, containerRef } = setup();
    const layer = createMockLayer({
      pos: { x: 1, y: 2, width: 30, height: 40 },
      operations: [
        {
          id: 'affine',
          kind: 'affine-transform',
          enabled: true,
          transform: { a: 1, b: 1, c: 1, d: 1, e: 0, f: 0 },
        },
      ],
    });
    act(() => result.current.draw(layer));
    expect(rafMocks.frames.size).toBe(0);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    frame();
    expect(ctx.stroke).not.toHaveBeenCalled();
  });

  it('rejects zero-size source geometry before a nonidentity affine can give it a positive bounding box', () => {
    const { result, ctx, containerRef } = setup();
    const layer = createMockLayer({
      pos: { x: 1, y: 2, width: 30, height: 40 },
      operations: [
        {
          id: 'affine',
          kind: 'affine-transform',
          enabled: true,
          transform: { a: 1, b: 0, c: 1, d: 1, e: 0, f: 0 },
        },
      ],
    });
    act(() => result.current.draw(layer));
    frame();
    expect(ctx.stroke).toHaveBeenCalledTimes(2);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(true);
    act(() => result.current.draw(layer, { width: 0 }));
    expect(rafMocks.frames.size).toBe(0);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 1, 72, 42);
    frame();
    expect(ctx.stroke).toHaveBeenCalledTimes(2);
  });

  it.each([
    { width: -1, height: 30 },
    { width: 30, height: -1 },
  ])('rejects negative selection path dimensions %j and clears the previous hover', ({ width, height }) => {
    const { result, ctx, containerRef } = setup();
    const layer = { pos: { x: 1, y: 2, width: 30, height: 40 } } as Layer;
    act(() => result.current.draw(layer));
    frame();
    const path = new Path2D();
    act(() => result.current.drawPath(path, { x: 1, y: 2, width, height }));
    expect(rafMocks.frames.size).toBe(0);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 1, 32, 42);
    frame();
    expect(ctx.stroke).not.toHaveBeenCalled();
    act(() => result.current.drawPath(path, { x: 1, y: 2, width: 30, height: 0 }));
    frame();
    expect(ctx.stroke).toHaveBeenLastCalledWith(path);
    expect(rafMocks.frames.size).toBe(1);
  });

  it('clears the painted hover when coincident selection points are refused by scheduling', () => {
    const { result, ctx, containerRef } = setup();
    const layer = { pos: { x: 1, y: 2, width: 30, height: 40 } } as Layer;
    act(() => result.current.draw(layer));
    frame();
    act(() =>
      result.current.drawPoints(
        [
          { x: 10, y: 20 },
          { x: 10, y: 20 },
        ],
        false
      )
    );
    expect(rafMocks.frames.size).toBe(0);
    expect(containerRef.current.classList.contains('cursor-grab')).toBe(false);
    expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 1, 32, 42);
    frame();
    expect(ctx.strokeRect).toHaveBeenCalledTimes(2);
    expect(ctx.stroke).not.toHaveBeenCalled();
    act(() => result.current.draw(layer));
    frame();
    expect(ctx.strokeRect).toHaveBeenLastCalledWith(1, 2, 30, 40);
    expect(rafMocks.frames.size).toBe(1);
  });

  it('rejects invalid custom-path bounds without suppressing a valid line', () => {
    const { result, ctx } = setup();
    const path = new Path2D();
    act(() => result.current.drawPath(path, { x: 1, y: 2, width: Infinity, height: 0 }));
    expect(rafMocks.frames.size).toBe(0);
    act(() => result.current.drawPath(path, { x: 1, y: 2, width: 30, height: 0 }));
    frame();
    expect(ctx.stroke).toHaveBeenLastCalledWith(path);
    expect(rafMocks.frames.size).toBe(1);
  });

  it('does not throw and stops animating when the overlay is detached before the first frame', () => {
    const { result, ctx, overlayRef } = setup();
    overlayRef.current = null;
    act(() =>
      result.current.drawPoints([
        { x: 0, y: 0 },
        { x: 10, y: 10 },
      ])
    );
    frame();
    expect(ctx.stroke).not.toHaveBeenCalled();
    expect(ctx.clearRect).not.toHaveBeenCalled();
    expect(rafMocks.frames.size).toBe(0);
  });
});
