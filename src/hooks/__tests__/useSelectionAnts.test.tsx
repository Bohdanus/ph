import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Selection } from '../../contexts/general-types.ts';
import type { DocumentFrame } from '../../contexts/document-frame.ts';
import { DASH_LENGTH, GAP_LENGTH, SPEED } from '../useAnts.ts';
import {
  ANT_GAP_COLOR,
  ANT_STROKE_COLOR,
  createSelectionRasterOutlineCanvas,
  selectionOutlineCacheHoldings,
  withTransientSelectionOutline,
  type SelectionMarchingAntsProps,
  useSelectionMarchingAnts,
} from '../useSelectionAnts.ts';
import { pageView } from '../../contexts/open-physical-scope.ts';
import {
  clearSelectionDragPreview,
  publishSelectionDragPreview,
  readSelectionDragPreview,
} from '../selection-drag-preview.ts';
import { createMockCanvasContext, createPixelCanvasContext } from '../../test/setup.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';

const FRAME: DocumentFrame = { x: 0, y: 0, width: 200, height: 120 };
const CANVAS_SIZE = { width: 200, height: 120 };

/**
 * A committed triangle whose normalized points sit inside `pos`, which is how the
 * store keeps them: absolute vertices are `points + pos`.
 */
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

describe('useSelectionMarchingAnts', () => {
  let rafMocks: ReturnType<typeof createRafMocks>;
  let origRaf: typeof requestAnimationFrame;
  let origCancel: typeof cancelAnimationFrame;

  beforeEach(() => {
    origRaf = globalThis.requestAnimationFrame;
    origCancel = globalThis.cancelAnimationFrame;

    rafMocks = createRafMocks();
    globalThis.requestAnimationFrame = rafMocks.requestAnimationFrame;
    globalThis.cancelAnimationFrame = rafMocks.cancelAnimationFrame;
    // The drag channel is a module-level slot on purpose, so it outlives this hook exactly as it
    // outlives a tool area. Nothing resets it for us between cases, and a leaked entry freezes the
    // ants for every test that follows — which reads as a mysteriously wrong speed, not as a leak.
    clearSelectionDragPreview();
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
    clearSelectionDragPreview();
    vi.restoreAllMocks();
  });

  function frame() {
    const pending = [...rafMocks.frames.values()];
    rafMocks.frames.clear();
    act(() => pending.forEach((callback) => callback(0)));
  }

  function setup(overrides: Partial<SelectionMarchingAntsProps> = {}) {
    const canvas = document.createElement('canvas');
    canvas.width = CANVAS_SIZE.width;
    canvas.height = CANVAS_SIZE.height;
    const ctx = createMockCanvasContext(canvas);
    // A plain assignment rather than `vi.spyOn`: `vi.restoreAllMocks` in the
    // teardown runs before React unmounts, so a spy would be restored to jsdom's
    // unimplemented `getContext` and the hook's unmount cleanup would call it.
    canvas.getContext = vi.fn(() => ctx) as unknown as HTMLCanvasElement['getContext'];

    const overlayRef = { current: canvas as HTMLCanvasElement | null };
    const props: SelectionMarchingAntsProps = {
      overlayRef,
      selections: [polygon()],
      documentFrame: FRAME,
      enabled: true,
      ...overrides,
    };
    const hook = renderHook((current: SelectionMarchingAntsProps) => useSelectionMarchingAnts(current), {
      initialProps: props,
    });

    return { ...hook, ctx, overlayRef, props };
  }

  /** The two colours, in paint order, for every stroke of the first frame. */
  function recordStrokes(ctx: CanvasRenderingContext2D) {
    const offsets: number[] = [];
    const colors: string[] = [];
    vi.mocked(ctx.stroke).mockImplementation(() => {
      offsets.push(ctx.lineDashOffset);
      colors.push(String(ctx.strokeStyle));
    });
    return { offsets, colors };
  }

  it('marches a two-tone dash along the closed contour and keeps marching', () => {
    const { ctx } = setup();
    expect(rafMocks.frames.size).toBe(1);

    const { offsets, colors } = recordStrokes(ctx);
    frame();

    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, CANVAS_SIZE.width, CANVAS_SIZE.height);
    expect(ctx.setLineDash).toHaveBeenCalledWith([DASH_LENGTH, GAP_LENGTH]);
    expect(colors).toEqual([ANT_STROKE_COLOR, ANT_GAP_COLOR]);
    expect(offsets).toEqual([0, DASH_LENGTH]);
    expect(ctx.save).toHaveBeenCalled();
    expect(ctx.restore).toHaveBeenCalled();

    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(path.moveTo).toHaveBeenCalledWith(10, 20);
    expect(path.lineTo).toHaveBeenCalledWith(40, 20);
    expect(path.lineTo).toHaveBeenCalledWith(40, 60);
    expect(path.closePath).toHaveBeenCalledOnce();

    frame();

    expect(offsets).toEqual([0, DASH_LENGTH, -SPEED, DASH_LENGTH - SPEED]);
    expect(rafMocks.frames.size).toBe(1);
  });

  it('clears the whole DPR-scaled backing store under identity', () => {
    const { ctx, overlayRef } = setup();
    overlayRef.current!.width = CANVAS_SIZE.width * 2;
    overlayRef.current!.height = CANVAS_SIZE.height * 2;

    frame();

    expect(vi.mocked(ctx.setTransform)).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, CANVAS_SIZE.width * 2, CANVAS_SIZE.height * 2);
    expect(vi.mocked(ctx.setTransform).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(ctx.clearRect).mock.invocationCallOrder[0]
    );
  });

  it('restores the raster outline clip and drawing state when painting throws', () => {
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return createElement('div');
      const element = createElement('canvas');
      const context = createPixelCanvasContext(element);
      element.getContext = vi.fn(() => context) as unknown as HTMLCanvasElement['getContext'];
      return element;
    }) as typeof document.createElement);
    const rasterMask = encodeRasterSelectionMask(Uint8Array.of(1, 1, 0, 1), 4, 1, {
      x: 0,
      y: 0,
      width: 4,
      height: 1,
    })!;
    const rasterSelection: Selection = {
      ...polygon({ id: 'throwing-raster-ants', pos: { x: 10, y: 20, width: 4, height: 1 }, points: [] }),
      rasterMask,
    };
    const { ctx } = setup({ selections: [rasterSelection] });
    let saveDepth = 0;
    let restoreUnderflow = false;
    let clipped = false;
    const clipStack: boolean[] = [];
    vi.mocked(ctx.save).mockImplementation(() => {
      saveDepth += 1;
      clipStack.push(clipped);
    });
    vi.mocked(ctx.restore).mockImplementation(() => {
      saveDepth -= 1;
      if (saveDepth < 0) restoreUnderflow = true;
      clipped = clipStack.pop() ?? false;
    });
    vi.mocked(ctx.clip).mockImplementation(() => {
      clipped = true;
    });
    vi.mocked(ctx.drawImage).mockImplementation(() => {
      throw new Error('raster outline draw failed');
    });

    const pending = [...rafMocks.frames.values()];
    rafMocks.frames.clear();
    expect(() => act(() => pending.forEach((callback) => callback(0)))).toThrow('raster outline draw failed');
    expect(ctx.restore).toHaveBeenCalledTimes(vi.mocked(ctx.save).mock.calls.length);
    expect(saveDepth).toBe(0);
    expect(restoreUnderflow).toBe(false);
    expect(clipped).toBe(false);
    expect(clipStack).toEqual([]);
  });

  describe('a selection drag', () => {
    /**
     * The whole of the drag-freeze rule in one assertion set: the offset is HELD, the border is
     * still STROKED, the loop is still ALIVE, and the phase is picked up again unchanged on
     * release.
     *
     * Each of those four is load-bearing and each fails differently. Holding the offset in a
     * cancelled frame would park the ants mid-drag; holding it by clearing the canvas would
     * satisfy "stop animating" by hiding the border, which is the opposite of the requirement;
     * and a loop that stopped instead of being fed a held offset would need a re-render to
     * restart, which a drag never produces — the tool area keeps the drag in a ref precisely so
     * the store does not change.
     */
    it('freezes the crawl, keeps painting the border, and resumes on the phase it left', () => {
      const { ctx } = setup();
      const { offsets } = recordStrokes(ctx);
      publishSelectionDragPreview({ kind: 'follow', selection: polygon() });

      frame();
      frame();
      frame();

      // Three frames, six strokes, and every offset identical: still dashed, no longer crawling.
      expect(offsets).toEqual([0, DASH_LENGTH, 0, DASH_LENGTH, 0, DASH_LENGTH]);
      // A live loop behind the hold. A cancelled frame leaves nothing scheduled, and the ants
      // would not come back until a re-render.
      expect(rafMocks.frames.size).toBe(1);

      clearSelectionDragPreview();
      frame();

      // Still 0 rather than a jump: nothing advanced the offset while the drag held it.
      expect(offsets).toEqual([0, DASH_LENGTH, 0, DASH_LENGTH, 0, DASH_LENGTH, 0, DASH_LENGTH]);
      expect(rafMocks.frames.size).toBe(1);
    });

    it('paints the dragged contour where the pointer put it, in place of the committed one', () => {
      const { ctx } = setup();
      publishSelectionDragPreview({
        kind: 'follow',
        selection: polygon({ pos: { x: 100, y: 200, width: 30, height: 40 } }),
      });

      frame();

      // Two strokes — the black/white pair — and one path. The committed contour is filtered out
      // by id, because painting it too would outline the same selection twice: once where the
      // pointer left it and once where it went.
      expect(ctx.stroke).toHaveBeenCalledTimes(2);
      const path = vi.mocked(ctx.stroke).mock.calls[0][0] as Path2D;
      expect(path.moveTo).toHaveBeenCalledWith(100, 200);
      expect(path.lineTo).toHaveBeenCalledWith(130, 200);
    });

    it('leaves every other selection crawling, because only the dragged one is frozen', () => {
      const other = polygon({ id: 'sel-2', pos: { x: 80, y: 90, width: 10, height: 10 } });
      const { ctx } = setup({ selections: [polygon(), other] });
      publishSelectionDragPreview({ kind: 'follow', selection: polygon() });

      frame();

      // Three contours' worth of strokes for two selections — the dragged pair plus the
      // untouched one — is the proof the filter is by id and not "replace the whole list".
      expect(ctx.stroke).toHaveBeenCalledTimes(4);
    });

    /**
     * A marquee being drawn is already on the tool overlay, one canvas ABOVE this one, and it is
     * the same rectangle the ants would otherwise outline. So the ants stand down rather than
     * draw a second, stale border beside it — which is what Adobe's `Select > Transform
     * Selection` does, swapping the ants for the transform box and restoring them on commit.
     *
     * The dash offset is deliberately left alone here too, so the restored ants pick up on the
     * phase they left instead of snapping to the top of the cycle.
     */
    it('stands down for a marquee on the tool overlay, then comes back on release', () => {
      const { ctx } = setup();
      frame();
      vi.mocked(ctx.stroke).mockClear();

      publishSelectionDragPreview({ kind: 'marquee' });
      frame();

      expect(ctx.stroke).not.toHaveBeenCalled();
      expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 0, CANVAS_SIZE.width, CANVAS_SIZE.height);
      // Alive, so the release below repaints without needing a re-render to wake the loop.
      expect(rafMocks.frames.size).toBe(1);

      clearSelectionDragPreview();
      frame();

      expect(vi.mocked(ctx.stroke).mock.calls.length).toBeGreaterThan(0);
      const path = vi.mocked(ctx.stroke).mock.calls[0][0] as Path2D;
      expect(path.moveTo).toHaveBeenCalledWith(10, 20);
      // `-SPEED + DASH_LENGTH`, not `DASH_LENGTH`: the offset the stand-down left in place is `0`
      // and only the frame after the release advanced it. A discarded phase would restart at 0
      // and read here as exactly `DASH_LENGTH`, which is what makes this a pin.
      expect(ctx.lineDashOffset).toBeCloseTo(DASH_LENGTH - SPEED, 6);
    });

    it('reads the slot rather than a value closed over at render', () => {
      const { ctx } = setup();
      frame();
      vi.mocked(ctx.stroke).mockClear();

      // Published after the hook rendered, with no re-render in between. This is exactly how a
      // drag reaches the loop: `publishSelectionDragPreview` is called from a pointermove inside
      // a ref, so nothing about the hook's props ever changes.
      publishSelectionDragPreview({ kind: 'marquee' });
      frame();

      expect(ctx.stroke).not.toHaveBeenCalled();
      expect(readSelectionDragPreview()).toEqual({ kind: 'marquee' });
    });
  });

  describe('the view zoom divisor (PEWORK-599)', () => {
    // `Main` puts CSS `scale(viewZoom)` on this canvas ON TOP of the contain fit, so what reaches the screen is
    // chrome * fit * zoom. Each number below changes with the zoom; a fit-only divisor fails them at zoom != 1.
    // These cases give the canvas a backing ratio fine enough to draw the exact chrome; the cases at the end give it
    // a coarse one.
    function setupAt(overrides: Partial<SelectionMarchingAntsProps>, backingRatio = 8) {
      const result = setup(overrides);
      result.overlayRef.current!.setAttribute('data-hidpi-ratio', String(backingRatio));
      return result;
    }

    it('keeps a 1 CSS px stroke and a 6 CSS px dash at 400% view zoom', () => {
      const { ctx } = setupAt({ viewZoomRef: { current: 4 } });
      const { offsets } = recordStrokes(ctx);

      frame();

      expect(ctx.setLineDash).toHaveBeenCalledWith([DASH_LENGTH / 4, GAP_LENGTH / 4]);
      expect(ctx.lineWidth).toBe(0.25);
      expect(offsets).toEqual([0, DASH_LENGTH / 4]);
      frame();
      // The crawl is a per-frame screen distance too.
      expect(offsets).toEqual([0, 1.5, -SPEED / 4, DASH_LENGTH / 4 - SPEED / 4]);
    });

    it('keeps the chrome constant at 25% view zoom', () => {
      const { ctx } = setupAt({ viewZoomRef: { current: 0.25 } });

      frame();

      expect(ctx.setLineDash).toHaveBeenCalledWith([DASH_LENGTH * 4, GAP_LENGTH * 4]);
      expect(ctx.lineWidth).toBe(4);
    });

    it('multiplies the contain fit and the view zoom', () => {
      const { ctx } = setupAt({ scaleRef: { current: 0.5 }, viewZoomRef: { current: 4 } });

      frame();

      // fit 0.5 x zoom 4 = 2 screen px per document px.
      expect(ctx.setLineDash).toHaveBeenCalledWith([DASH_LENGTH / 2, GAP_LENGTH / 2]);
      expect(ctx.lineWidth).toBe(0.5);
    });

    it('reads the zoom every frame, so a zoom change applies without a re-render', () => {
      const viewZoomRef = { current: 1 };
      const { ctx } = setupAt({ viewZoomRef });

      frame();
      expect(ctx.lineWidth).toBe(1);
      viewZoomRef.current = 2;
      frame();

      expect(ctx.lineWidth).toBe(0.5);
    });

    it.each([0, -2, Number.NaN, Number.POSITIVE_INFINITY])('treats %s as no zoom', (bad) => {
      const { ctx } = setupAt({ viewZoomRef: { current: bad } });

      frame();

      expect(ctx.setLineDash).toHaveBeenCalledWith([DASH_LENGTH, GAP_LENGTH]);
      expect(ctx.lineWidth).toBe(1);
    });

    it('keeps the vector phase continuous across the dash-cycle wrap at a non-integer zoom', () => {
      const { ctx } = setupAt({ viewZoomRef: { current: 2.5 } });
      const { offsets } = recordStrokes(ctx);
      const cycle = (DASH_LENGTH + GAP_LENGTH) / 2.5;

      for (let i = 0; i < 40; i += 1) frame();

      // Every painted phase stays inside one cycle, and each step is exactly the screen speed.
      const phases = offsets.filter((_, index) => index % 2 === 0);
      for (const phase of phases) expect(Math.abs(phase)).toBeLessThan(cycle);
      for (let i = 1; i < phases.length; i += 1) {
        const step = (phases[i - 1]! - phases[i]!) % cycle;
        expect(Math.abs((((step % cycle) + cycle) % cycle) - SPEED / 2.5)).toBeLessThan(1e-9);
      }
    });

    const rectangle = (): Selection =>
      polygon({
        id: 'rect-1',
        geometry: 'rectangle',
        sourceTool: 'rectangular-selection',
        points: [
          [
            { x: 0, y: 0 },
            { x: 30, y: 0 },
            { x: 30, y: 40 },
            { x: 0, y: 40 },
          ],
        ],
      });

    // What reaches the screen is canvas length * fit * zoom (object-contain, then CSS scale()); rotate() and translate()
    // in the view transform do not change a length. So for a polygon and a rectangle, at the card's zooms and at a
    // fractional fit, the stroke must come out at 1 CSS px and each of the dash and the gap at 6.
    it.each([
      [1, 1],
      [4, 1],
      [0.25, 1],
      [4, 0.8],
      [0.25, 0.8],
      [1, 0.8],
      [2.5, 1 / 3],
    ])(
      'draws a 1 px stroke and a 6 px dash and gap on screen at zoom %s and fit %s, polygon and rectangle',
      (zoom, fit) => {
        for (const selection of [polygon(), rectangle()]) {
          const { ctx, unmount } = setupAt({
            selections: [selection],
            scaleRef: { current: fit },
            viewZoomRef: { current: zoom },
          });

          frame();

          const [dash, gap] = vi.mocked(ctx.setLineDash).mock.calls.at(-1)![0] as number[];
          expect(ctx.lineWidth * fit * zoom).toBeCloseTo(1, 12);
          expect(dash! * fit * zoom).toBeCloseTo(6, 12);
          expect(gap! * fit * zoom).toBeCloseTo(6, 12);
          unmount();
        }
      }
    );

    it.each([1, 2, 3])('does not fold the physical device pixel ratio into the divisor (dpr %s)', (dpr) => {
      // `Main` sizes this backing store at width * dpr and keeps a scale(dpr) transform, so the loop draws in
      // document px and the ratio cancels. A divisor that included it would make the stroke dpr times too thin.
      vi.stubGlobal('devicePixelRatio', dpr);
      try {
        const { ctx, overlayRef } = setupAt({ scaleRef: { current: 0.25 }, viewZoomRef: { current: 4 } }, dpr);
        overlayRef.current!.width = CANVAS_SIZE.width * dpr;
        overlayRef.current!.height = CANVAS_SIZE.height * dpr;

        frame();

        expect(ctx.lineWidth).toBe(1);
        expect(ctx.setLineDash).toHaveBeenCalledWith([DASH_LENGTH, GAP_LENGTH]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('paints a dragged vector contour on the vector phase and the zoomed dash length', () => {
      const { ctx } = setupAt({ viewZoomRef: { current: 4 } });
      const { offsets } = recordStrokes(ctx);
      frame();
      frame();
      offsets.length = 0;

      publishSelectionDragPreview({ kind: 'follow', selection: polygon() });
      frame();

      // Two crawling frames moved the vector phase by 2 * SPEED / 4 (the raster phase would be 2 * SPEED); a
      // dragged contour holds that phase, and its second stroke is half a vector cycle on, not DASH_LENGTH.
      expect(offsets).toHaveLength(2);
      expect(offsets[0]).toBeCloseTo((-2 * SPEED) / 4, 12);
      expect(offsets[1]).toBeCloseTo((-2 * SPEED) / 4 + DASH_LENGTH / 4, 12);
    });

    it('leaves the raster-mask pattern on the contain fit alone at 400% view zoom', () => {
      // The raster edge keeps its fit-only transform and cycle (a separate, known limitation of the card).
      const createElement = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
        if (tag !== 'canvas') return createElement('div');
        const element = createElement('canvas');
        const context = createPixelCanvasContext(element);
        element.getContext = vi.fn(() => context) as unknown as HTMLCanvasElement['getContext'];
        return element;
      }) as typeof document.createElement);
      // A mask no other case uses: the outline canvas is cached by mask data, and a shared one would change what
      // 'builds and reuses a raster outline canvas' sees later in this file.
      const rasterMask = encodeRasterSelectionMask(Uint8Array.of(1, 0, 1), 3, 1, { x: 0, y: 0, width: 3, height: 1 })!;
      const rasterSelection: Selection = {
        ...polygon({ id: 'raster-zoom', pos: { x: 10, y: 20, width: 3, height: 1 }, points: [] }),
        rasterMask,
      };
      const pattern = { setTransform: vi.fn() };
      const { ctx } = setupAt({
        selections: [rasterSelection],
        scaleRef: { current: 0.5 },
        viewZoomRef: { current: 4 },
      });
      ctx.createPattern = vi.fn(() => pattern as unknown as CanvasPattern);

      for (let i = 0; i < 10; i += 1) frame();

      const transforms = pattern.setTransform.mock.calls.map(([transform]) => transform as DOMMatrix2DInit);
      expect(transforms[0]).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
      // 1 / fit = 2 on every frame, and a crawl of SPEED / fit per frame inside a (DASH + GAP) / fit = 24 cycle.
      expect(transforms[9]!.a).toBe(2);
      expect(transforms[9]!.e).toBeCloseTo(-9 * (SPEED / 0.5), 9);

      // A dragged raster selection is drawn by the other call site, which must keep the same fit-only transform.
      publishSelectionDragPreview({ kind: 'follow', selection: rasterSelection });
      frame();
      expect(pattern.setTransform.mock.calls.at(-1)![0]).toMatchObject({ a: 2, d: 2 });
    });

    // Screen length is canvas length * fit * zoom, and one backing px is `fit * zoom / ratio` CSS px: a stroke under
    // it was drawn translucent, down to nothing at 400% on a 1x display.
    it.each([
      // fit, zoom, ratio -> expected stroke and dash in document px
      [1, 4, 1, 1, 2],
      [1, 4, 2, 0.5, 1.5],
      [1, 32, 2, 0.5, 1],
      [0.5, 4, 1, 1, 3],
    ])(
      'never draws under one backing px wide or two per dash (fit %s, zoom %s, ratio %s)',
      (fit, zoom, ratio, width, dash) => {
        const { ctx } = setupAt({ scaleRef: { current: fit }, viewZoomRef: { current: zoom } }, ratio);
        const { offsets } = recordStrokes(ctx);

        frame();
        frame();

        expect(ctx.lineWidth).toBe(width);
        expect(ctx.setLineDash).toHaveBeenLastCalledWith([dash, dash]);
        // The crawl stays one cycle per 30 frames.
        expect(offsets[2]).toBeCloseTo((-SPEED * dash) / DASH_LENGTH, 12);
      }
    );

    it('leaves unit zoom and zooming out alone where the fit already draws under one backing px', () => {
      // A small document upscaled by the fit: 12 screen px per document px.
      for (const zoom of [1, 0.5]) {
        const { ctx, unmount } = setupAt({ scaleRef: { current: 12 }, viewZoomRef: { current: zoom } }, 1);

        frame();

        expect(ctx.lineWidth).toBeCloseTo(1 / (12 * zoom), 12);
        expect(ctx.setLineDash).toHaveBeenLastCalledWith([6 / (12 * zoom), 6 / (12 * zoom)]);
        unmount();
      }
    });
  });

  describe('the contain fit divisor', () => {
    // This canvas is sized to the DOCUMENT and displayed with `object-contain`, so a context draws
    // in document px while `LINE_WIDTH`/`DASH_LENGTH`/`GAP_LENGTH`/`SPEED` are CSS px. Every
    // assertion below is stated as a NUMBER THAT CHANGES WITH THE SCALE, because a test that
    // hardcodes 6 asserts only that the code still runs.
    it('divides the chrome and the crawl rate by a scale below 1', () => {
      const { ctx } = setup({ scaleRef: { current: 0.5 } });
      const { offsets } = recordStrokes(ctx);

      frame();

      // Undivivided this is [6, 6] and `lineWidth` 1 — a sub-pixel stroke at half zoom.
      expect(ctx.setLineDash).toHaveBeenCalledWith([DASH_LENGTH / 0.5, GAP_LENGTH / 0.5]);
      expect(ctx.lineWidth).toBe(2);
      expect(offsets).toEqual([0, DASH_LENGTH / 0.5]);

      frame();

      // `SPEED` is a per-frame distance, so it is divided by the same factor: undivided this is
      // -1, which crawls at half the apparent speed.
      expect(offsets).toEqual([0, 12, -SPEED / 0.5, DASH_LENGTH / 0.5 - SPEED / 0.5]);
    });

    it('divides the chrome and the crawl rate by a scale above 1', () => {
      const { ctx } = setup({ scaleRef: { current: 2 } });
      const { offsets } = recordStrokes(ctx);

      frame();

      expect(ctx.setLineDash).toHaveBeenCalledWith([DASH_LENGTH / 2, GAP_LENGTH / 2]);
      expect(ctx.lineWidth).toBe(0.5);
      expect(offsets).toEqual([0, DASH_LENGTH / 2]);

      frame();

      expect(offsets).toEqual([0, 3, -SPEED / 2, DASH_LENGTH / 2 - SPEED / 2]);
    });

    it('wraps the dash offset on the DIVIDED cycle, not the constant one', () => {
      // The trap: `DASH_CYCLE` was a module constant equal to the UNDIVIDED cycle. At a scale below
      // 1 the dashes are LONGER in document px than that, so offsetting by the constant wraps the
      // offset in the middle of a dash and the pattern jumps twice per cycle — a visible stutter,
      // and one that no assertion on the first two frames can see.
      const scale = 0.5;
      const { ctx } = setup({ scaleRef: { current: scale } });
      const seen: number[] = [];
      vi.mocked(ctx.stroke).mockImplementation(() => seen.push(ctx.lineDashOffset));

      const cycle = (DASH_LENGTH + GAP_LENGTH) / scale;
      for (let i = 0; i < Math.ceil(cycle / (SPEED / scale)) + 1; i++) frame();

      // Every offset stays inside one divided cycle, in the negative half-open range JS `%` gives.
      expect(Math.min(...seen)).toBeGreaterThanOrEqual(-cycle);
      // And the modulo is the DIVIDED cycle: an undivided modulus could not hold this bound, since
      // the offsets would have run on to -24 while the bound it can prove is -12.
      expect(Math.min(...seen)).toBeLessThan(-(DASH_LENGTH + GAP_LENGTH));
    });

    it('reads 1 and draws exactly what it drew before the divisor existed', () => {
      // The omitted `scaleRef` is the case every existing caller hits until `useContainScale` has
      // measured, and 1 is the identity divisor. This is the control for the three above: if the
      // divisor were read from anywhere else, this would go red with them.
      const { ctx } = setup();
      const { offsets } = recordStrokes(ctx);

      frame();

      expect(ctx.setLineDash).toHaveBeenCalledWith([DASH_LENGTH, GAP_LENGTH]);
      expect(ctx.lineWidth).toBe(1);
      expect(offsets).toEqual([0, DASH_LENGTH]);
    });
  });

  it('paints at full opacity, whatever globalAlpha the context was left holding', () => {
    // The merge added `resetOverlayAlpha` to this loop, and this is what holds it. Without the
    // reset the ants inherit whatever the context's current alpha is, and two 1px strokes are
    // the first thing that would show it: the layer-outline loop this one sits beside resets for
    // the same reason (`useAnts.ts:57`).
    //
    // The precondition is the load-bearing half. `createMockCanvasContext` initialises
    // `globalAlpha` to 1, so asserting 1 afterwards would pass whether or not the reset exists —
    // the context has to be handed a value to lose.
    const { ctx } = setup();
    ctx.globalAlpha = 0.2;
    const alphaAtStroke: number[] = [];
    vi.mocked(ctx.stroke).mockImplementation(() => {
      alphaAtStroke.push(ctx.globalAlpha);
    });

    frame();

    expect(alphaAtStroke.length).toBeGreaterThan(0);
    expect(alphaAtStroke.every((alpha) => alpha === 1)).toBe(true);
  });

  it('marches every active selection, and a boundary traced by the magic wand included', () => {
    const { ctx } = setup({ selections: [polygon(), polygon({ id: 'sel-2', sourceTool: 'magic-wand' })] });
    frame();

    expect(ctx.stroke).toHaveBeenCalledTimes(4);
    expect(rafMocks.frames.size).toBe(1);
  });

  it('builds and reuses a raster outline canvas for a packed selection', () => {
    const createElement = document.createElement.bind(document);
    const createdCanvases: HTMLCanvasElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return createElement('div');
      const element = createElement('canvas');
      const context = createPixelCanvasContext(element);
      element.getContext = vi.fn(() => context) as unknown as HTMLCanvasElement['getContext'];
      createdCanvases.push(element);
      return element;
    }) as typeof document.createElement);
    const mask = encodeRasterSelectionMask(Uint8Array.of(1), 1, 1, { x: 0, y: 0, width: 1, height: 1 })!;

    const outline = createSelectionRasterOutlineCanvas(mask);

    expect(outline).not.toBeNull();
    expect(outline?.canvas.width).toBe(3);
    expect(outline?.canvas.height).toBe(3);
    expect(outline?.width).toBe(3);
    expect(outline?.height).toBe(3);
    expect(createSelectionRasterOutlineCanvas(mask)).toBe(outline);
    expect(createdCanvases).toHaveLength(1);
    const imageData = vi.mocked(createdCanvases[0]!.getContext('2d')!.putImageData).mock.calls[0]![0];
    expect([imageData.data[7], imageData.data[15], imageData.data[19], imageData.data[23], imageData.data[31]]).toEqual(
      [255, 255, 255, 255, 255]
    );
  });

  it('uses nearest-neighbor when drawing the binary raster outline and restores context state', () => {
    const mask = encodeRasterSelectionMask(Uint8Array.of(1), 1, 1, { x: 0, y: 0, width: 1, height: 1 })!;
    const selection: Selection = {
      ...polygon({ id: 'nearest-neighbor-raster-ants', pos: { x: 10, y: 20, width: 1, height: 1 }, points: [] }),
      rasterMask: mask,
    };
    const { ctx } = setup({ selections: [selection] });
    const smoothingStack: boolean[] = [];
    const smoothingDuringDraw: boolean[] = [];
    vi.mocked(ctx.save).mockImplementation(() => smoothingStack.push(ctx.imageSmoothingEnabled));
    vi.mocked(ctx.restore).mockImplementation(() => {
      const previous = smoothingStack.pop();
      if (previous !== undefined) ctx.imageSmoothingEnabled = previous;
    });
    vi.mocked(ctx.drawImage).mockImplementation(() => smoothingDuringDraw.push(ctx.imageSmoothingEnabled));

    frame();

    expect(smoothingDuringDraw).toEqual([false]);
    expect(ctx.imageSmoothingEnabled).toBe(true);
    expect(smoothingStack).toEqual([]);
  });

  it('reuses an outline for a new mask object with identical dimensions and packed contents', () => {
    const createElement = document.createElement.bind(document);
    const createdCanvases: HTMLCanvasElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return createElement('div');
      const element = createElement('canvas');
      const context = createPixelCanvasContext(element);
      element.getContext = vi.fn(() => context) as unknown as HTMLCanvasElement['getContext'];
      createdCanvases.push(element);
      return element;
    }) as typeof document.createElement);
    const mask = encodeRasterSelectionMask(Uint8Array.of(1, 1, 0, 1), 2, 2, {
      x: 0,
      y: 0,
      width: 2,
      height: 2,
    })!;
    const previewOutline = createSelectionRasterOutlineCanvas(mask);
    const committedMask = { ...mask };

    const committedOutline = createSelectionRasterOutlineCanvas(committedMask);

    expect(committedMask).not.toBe(mask);
    expect(committedOutline).toBe(previewOutline);
    expect(createdCanvases).toHaveLength(1);
  });

  it('retries a refused full-resolution outline with a smaller bounded display mask', () => {
    const createElement = document.createElement.bind(document);
    const createdCanvases: HTMLCanvasElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return createElement('div');
      const element = createElement('canvas');
      const context = createdCanvases.length === 0 ? null : createPixelCanvasContext(element);
      element.getContext = vi.fn(() => context) as unknown as HTMLCanvasElement['getContext'];
      createdCanvases.push(element);
      return element;
    }) as typeof document.createElement);
    const mask = encodeRasterSelectionMask(new Uint8Array(8 * 8).fill(1), 8, 8, {
      x: 0,
      y: 0,
      width: 8,
      height: 8,
    })!;

    const outline = createSelectionRasterOutlineCanvas(mask);

    expect(createdCanvases).toHaveLength(2);
    expect(outline?.scaleFactor).toBe(2);
    expect(outline?.canvas.width).toBe(6);
    expect(outline?.canvas.height).toBe(6);
    expect(outline?.width).toBe(10);
    expect(outline?.height).toBe(10);
  });

  it('keeps a valid elongated selection outline when the browser rejects tall canvases', () => {
    const createElement = document.createElement.bind(document);
    const createdCanvases: HTMLCanvasElement[] = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return createElement('div');
      const element = createElement('canvas');
      let height = element.height;
      Object.defineProperty(element, 'height', {
        configurable: true,
        get: () => height,
        set: (nextHeight: number) => {
          if (nextHeight > 4_096) throw new Error('canvas dimension limit');
          height = nextHeight;
        },
      });
      const context = createPixelCanvasContext(element);
      element.getContext = vi.fn(() => context) as unknown as HTMLCanvasElement['getContext'];
      createdCanvases.push(element);
      return element;
    }) as typeof document.createElement);
    const source = new Uint8Array(262_144);
    source[0] = 1;
    const mask = encodeRasterSelectionMask(source, 1, source.length, {
      x: 0,
      y: 0,
      width: 1,
      height: source.length,
    })!;

    const outline = createSelectionRasterOutlineCanvas(mask);

    expect(outline).not.toBeNull();
    expect(outline?.scaleFactor).toBe(128);
    expect(outline?.width).toBe(3);
    expect(outline?.height).toBe(source.length + 2);
    expect(createdCanvases.some((canvas) => canvas.height <= 4_096)).toBe(true);
  });

  it('downsamples outlines whose bordered canvas would exceed the pixel-area budget', () => {
    const createElement = document.createElement.bind(document);
    const attemptedDimensions: Array<[number, number]> = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return createElement('div');
      const element = createElement('canvas');
      element.getContext = vi.fn(() => {
        attemptedDimensions.push([element.width, element.height]);
        return null;
      }) as unknown as HTMLCanvasElement['getContext'];
      return element;
    }) as typeof document.createElement);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const width = 4_096;
    const height = 4_096;
    const encodedLength = Math.ceil(Math.ceil((width * height) / 8) / 3) * 4;
    const mask = { width, height, data: `QAAA${'A'.repeat(encodedLength - 5)}=` };

    createSelectionRasterOutlineCanvas(mask);

    expect(attemptedDimensions.length).toBeGreaterThan(0);
    expect(attemptedDimensions[0]).toEqual([2_050, 2_050]);
    expect(attemptedDimensions.every(([canvasWidth, canvasHeight]) => canvasWidth * canvasHeight <= 16_777_216)).toBe(
      true
    );
  });

  it('marches raster-backed selections without constructing a vector path', () => {
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return createElement('div');
      const element = createElement('canvas');
      const context = createPixelCanvasContext(element);
      element.getContext = vi.fn(() => context) as unknown as HTMLCanvasElement['getContext'];
      return element;
    }) as typeof document.createElement);
    const rasterMask = encodeRasterSelectionMask(Uint8Array.of(1), 1, 1, {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    })!;
    const rasterSelection: Selection = {
      ...polygon({ id: 'raster-ants', pos: { x: 10, y: 20, width: 1, height: 1 }, points: [] }),
      rasterMask,
    };
    const { ctx } = setup({ selections: [rasterSelection] });

    frame();

    expect(ctx.stroke).not.toHaveBeenCalled();
    expect(ctx.drawImage).toHaveBeenCalledWith(expect.any(HTMLCanvasElement), 9, 19, 3, 3);
    expect(rafMocks.frames.size).toBe(1);
  });

  it('converts document points to canvas coordinates through the frame', () => {
    const { ctx } = setup({ documentFrame: { x: 100, y: 50, width: 300, height: 300 } });
    frame();

    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(path.moveTo).toHaveBeenCalledWith(-90, -30);
    expect(path.lineTo).toHaveBeenCalledWith(-60, -30);
  });

  it('repaints replacement geometry on the next frame rather than restarting the loop', () => {
    const { ctx, props, rerender } = setup();
    frame();
    const scheduled = rafMocks.requestAnimationFrame.mock.calls.length;
    vi.mocked(ctx.stroke).mockClear();

    rerender({
      ...props,
      selections: [
        polygon({
          id: 'sel-2',
          pos: { x: 60, y: 0, width: 10, height: 10 },
          points: [
            [
              { x: 0, y: 0 },
              { x: 10, y: 0 },
              { x: 10, y: 10 },
            ],
          ],
        }),
      ],
    });

    // The loop was already running, so replacing a selection must not cancel it and
    // queue a second one — two loops would march at double speed.
    expect(rafMocks.requestAnimationFrame).toHaveBeenCalledTimes(scheduled);

    frame();

    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(path.moveTo).toHaveBeenCalledWith(60, 0);
  });

  it('cancels the loop and clears the canvas once nothing is left to animate', () => {
    const { ctx, props, rerender } = setup();
    frame();
    expect(rafMocks.frames.size).toBe(1);

    rerender({ ...props, selections: [] });

    expect(rafMocks.frames.size).toBe(0);
    expect(rafMocks.cancelAnimationFrame).toHaveBeenCalled();
    expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 0, CANVAS_SIZE.width, CANVAS_SIZE.height);

    vi.mocked(ctx.stroke).mockClear();
    frame();

    expect(ctx.stroke).not.toHaveBeenCalled();
  });

  it('never schedules a frame while disabled', () => {
    const { ctx } = setup({ enabled: false });

    expect(rafMocks.frames.size).toBe(0);
    expect(ctx.stroke).not.toHaveBeenCalled();
  });

  it.each([
    ['an inactive selection', { isActive: false }],
    ['a degenerate selection', { points: [[{ x: 0, y: 0 }]] }],
  ])('ignores %s', (_label, overrides) => {
    const { ctx } = setup({ selections: [polygon(overrides)] });

    expect(rafMocks.frames.size).toBe(0);
    expect(ctx.stroke).not.toHaveBeenCalled();
  });

  /**
   * The rectangle case used to sit in the table above as a third row, asserting the ants
   * skipped `geometry: 'rectangle'` on the stated ground that `useRect` strokes that border on
   * the tool overlay. It is a pin on behaviour that has deliberately changed, so it is removed
   * here rather than weakened, and this is the test that took its place: the rectangle marches
   * like everything else.
   *
   * It matters that the CONTOUR is checked and not merely that something was stroked. A
   * rectangle's normalized `points` are its four corners, so a path through them at
   * `pos + point` is the rectangle, and reading those coordinates back off the recorded calls
   * is what proves the border is in the right place rather than merely present.
   */
  it('marches a rectangle selection, the way it marches a polygon', () => {
    const { ctx } = setup({
      selections: [
        polygon({
          geometry: 'rectangle',
          sourceTool: 'rectangular-selection',
          // The four corners, normalized into `pos`, which is the shape
          // `createCommittedRectangleSelection` commits and the only thing that makes this a
          // rectangle rather than the triangle the fixture above describes.
          points: [
            [
              { x: 0, y: 0 },
              { x: 30, y: 0 },
              { x: 30, y: 40 },
              { x: 0, y: 40 },
            ],
          ],
        }),
      ],
    });

    expect(rafMocks.frames.size).toBe(1);
    frame();

    const path = vi.mocked(ctx.stroke).mock.calls[0][0] as Path2D;
    expect(path.moveTo).toHaveBeenCalledWith(10, 20);
    expect(path.lineTo).toHaveBeenCalledWith(40, 20);
    expect(path.lineTo).toHaveBeenCalledWith(40, 60);
    expect(path.lineTo).toHaveBeenCalledWith(10, 60);
    expect(path.closePath).toHaveBeenCalledOnce();
  });

  it('marches every contour of a multi-contour selection, even a nested hole', () => {
    const { ctx } = setup({
      selections: [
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
      ],
    });
    frame();

    const path = vi.mocked(ctx.stroke).mock.calls.at(-1)![0] as Path2D;
    expect(path.moveTo).toHaveBeenCalledTimes(2);
    expect(path.closePath).toHaveBeenCalledTimes(2);
    expect(path.moveTo).toHaveBeenNthCalledWith(1, 10, 20);
    expect(path.moveTo).toHaveBeenNthCalledWith(2, 20, 30);
  });

  it('cancels the pending frame and clears the canvas on unmount', () => {
    const { ctx, unmount } = setup();
    unmount();

    expect(rafMocks.frames.size).toBe(0);
    expect(rafMocks.cancelAnimationFrame).toHaveBeenCalled();
    expect(ctx.clearRect).toHaveBeenLastCalledWith(0, 0, CANVAS_SIZE.width, CANVAS_SIZE.height);
  });

  it('halts instead of spinning when the overlay canvas is gone', () => {
    const { overlayRef } = setup();
    frame();
    expect(rafMocks.frames.size).toBe(1);

    overlayRef.current = null;
    frame();

    expect(rafMocks.frames.size).toBe(0);
  });

  it('tolerates mounting without a canvas at all', () => {
    const { unmount } = renderHook(() =>
      useSelectionMarchingAnts({ overlayRef: { current: null }, selections: [polygon()], documentFrame: FRAME })
    );

    expect(rafMocks.frames.size).toBe(1);
    expect(() => frame()).not.toThrow();
    expect(rafMocks.frames.size).toBe(0);
    unmount();
  });

  describe('a transient outline (PEWORK-2068)', () => {
    let created: HTMLCanvasElement[];
    let contextFor: (element: HTMLCanvasElement) => CanvasRenderingContext2D | null;

    beforeEach(() => {
      created = [];
      contextFor = createPixelCanvasContext;
      const createElement = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
        if (tag !== 'canvas') return createElement('div');
        const element = createElement('canvas');
        const context = contextFor(element);
        element.getContext = vi.fn(() => context) as unknown as HTMLCanvasElement['getContext'];
        created.push(element);
        return element;
      }) as typeof document.createElement);
    });

    // A different mask for each number, so no test meets another's cache entry.
    const maskOf = (bits: number) =>
      encodeRasterSelectionMask(
        Uint8Array.from({ length: 16 }, (_, bit) => (bits >> bit) & 1),
        4,
        4,
        { x: 0, y: 0, width: 4, height: 4 }
      )!;

    it('is reset once drawn and never enters the committed cache', () => {
      const before = selectionOutlineCacheHoldings().length;
      const committed = createSelectionRasterOutlineCanvas(maskOf(0x9001))!;
      const held = selectionOutlineCacheHoldings().length;

      for (let index = 1; index <= 24; index += 1) {
        let shown = 0;
        withTransientSelectionOutline(maskOf(0x9100 + index), (outline) => {
          shown = outline?.canvas.width ?? 0;
        });
        expect(shown).toBe(6);
        expect(created.at(-1)!.width).toBe(0);
      }

      expect(held).toBeGreaterThan(before);
      expect(selectionOutlineCacheHoldings()).toHaveLength(held);
      expect(committed.canvas.width).toBe(6);
      expect(createSelectionRasterOutlineCanvas(maskOf(0x9001))).toBe(committed);
    });

    it('does not borrow the committed outline of the same mask, so it cannot reset it', () => {
      const committed = createSelectionRasterOutlineCanvas(maskOf(0x9002))!;

      withTransientSelectionOutline(maskOf(0x9002), (outline) => expect(outline?.canvas).not.toBe(committed.canvas));

      expect(committed.canvas.width).toBe(6);
    });

    it('paints the same pixels as the committed outline', () => {
      const alpha: number[][] = [];
      contextFor = (element) => {
        const context = createPixelCanvasContext(element);
        vi.mocked(context.putImageData).mockImplementation((data: ImageData) => {
          alpha.push(Array.from(data.data));
        });
        return context;
      };

      withTransientSelectionOutline(maskOf(0x9003), () => undefined);
      createSelectionRasterOutlineCanvas(maskOf(0x9003));

      expect(alpha).toHaveLength(2);
      expect(alpha[0]).toEqual(alpha[1]);
    });

    it('is reset when drawing it throws, and the failure is kept', () => {
      expect(() =>
        withTransientSelectionOutline(maskOf(0x9004), () => {
          throw new Error('draw failed');
        })
      ).toThrow('draw failed');

      expect(created).toHaveLength(1);
      expect(created[0]!.width).toBe(0);
    });

    it('allocates nothing more while a refused reset is owed, and recovers once it is confirmed', () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      let refuse = true;
      const shown: boolean[] = [];
      withTransientSelectionOutline(maskOf(0x9005), (outline) => {
        const canvas = outline!.canvas;
        Object.defineProperty(canvas, 'width', {
          configurable: true,
          get: () => (refuse ? 6 : 0),
          set: () => {
            if (refuse) throw new Error('reset refused');
          },
        });
      });
      expect(pageView().hasUnsettledMemory()).toBe(true);

      withTransientSelectionOutline(maskOf(0x9006), (outline) => shown.push(outline !== null));
      expect(shown).toEqual([false]);
      expect(created).toHaveLength(1);

      refuse = false;
      expect(pageView().retryUnsettledMemory()).toBe(false);
      withTransientSelectionOutline(maskOf(0x9007), (outline) => shown.push(outline !== null));
      expect(shown).toEqual([false, true]);
    });

    it('stops at an attempt whose canvas it cannot reset', () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      let refuse = true;
      contextFor = (element) => {
        Object.defineProperty(element, 'width', {
          configurable: true,
          get: () => (refuse ? 6 : 0),
          set: (value: number) => {
            if (value === 0 && refuse) throw new Error('reset refused');
          },
        });
        return null;
      };

      withTransientSelectionOutline(maskOf(0x9008), (outline) => expect(outline).toBeNull());

      expect(created).toHaveLength(1);
      refuse = false;
      expect(pageView().retryUnsettledMemory()).toBe(false);
    });
  });
});
