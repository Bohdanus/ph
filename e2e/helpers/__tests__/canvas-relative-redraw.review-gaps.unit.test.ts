// PROPOSED (review of PEWORK-1071). Paste as e2e/helpers/__tests__/canvas-relative-redraw.review-gaps.unit.test.ts
// Run: npx vitest run --config vitest.e2e.config.ts e2e/helpers/__tests__/canvas-relative-redraw.review-gaps.unit.test.ts
// Every test passes at HEAD a39cd608d; each one fails on at least one mutant listed in the review report.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Locator, Page } from '@playwright/test';
import { waitForCanvasRelativePixels, type CanvasPixelPredicate, type CanvasRelativeClip } from '../canvas-redraw';
import { viewportClip, type BoundingBox, type ViewportClip } from '../canvas-helpers';
import { createScrollModel, type ScrollModel } from './canvas-helpers.fixtures';

/** A canvas box in PAGE coordinates; `boundingBox()` reports it VIEWPORT-relative (minus the scroll). */
interface PageBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Event = 'beforeScreenshot' | 'afterScreenshot' | 'wait';

interface Harness {
  page: Page;
  scroll: ScrollModel;
  screenshot: Mock<(options: { clip: ViewportClip }) => Promise<Buffer>>;
  state: { box: PageBox | null };
}

function createHarness(options: {
  box: PageBox | null;
  viewportHeight?: number;
  documentHeight?: number;
  initialScrollY?: number;
  /** Runs at each event; may mutate `state.box`. `count` is the 1-based occurrence of that event. */
  on?: (event: Event, count: number, state: { box: PageBox | null }) => void;
}): Harness {
  const state: { box: PageBox | null } = { box: options.box };
  const counts: Record<Event, number> = { beforeScreenshot: 0, afterScreenshot: 0, wait: 0 };
  const fire = (event: Event) => {
    counts[event] += 1;
    options.on?.(event, counts[event], state);
  };
  const scroll = createScrollModel({
    viewportHeight: options.viewportHeight ?? 150,
    viewportWidth: 1000,
    documentHeight: options.documentHeight ?? 1200,
    initialScrollY: options.initialScrollY ?? 0,
  });
  const screenshot = vi.fn(async (_options: { clip: ViewportClip }) => {
    fire('beforeScreenshot');
    const png = Buffer.from('capture');
    fire('afterScreenshot');
    return png;
  });
  const boundingBox = vi.fn(async (): Promise<BoundingBox | null> => {
    const box = state.box;
    return box ? { ...box, y: box.y - scroll.scrollY() } : null;
  });
  const workspaceContainer = {
    getAttribute: vi.fn(async (name: string) => {
      if (name === 'data-view-rotation') return '0';
      if (name === 'data-fit-document-width') return '800';
      if (name === 'data-fit-document-height') return '600';
      return null;
    }),
  } as unknown as Locator;
  const canvasLocator = { boundingBox } as unknown as Locator;
  const page = {
    screenshot,
    waitForTimeout: vi.fn(async (ms: number) => {
      vi.advanceTimersByTime(ms);
      fire('wait');
    }),
    evaluate: scroll.evaluate,
    getByTestId: vi.fn((testId: string) => (testId === 'workspace-container' ? workspaceContainer : canvasLocator)),
  } as unknown as Page;
  return { page, scroll, screenshot: screenshot as unknown as Harness['screenshot'], state };
}

/** Deterministic doubles with a FULL 53-bit mantissa, so float rounding actually occurs (a 32-bit LCG hides it). */
function makeRandom(seed: number): () => number {
  let a = seed >>> 0;
  const next32 = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return () => (next32() * 2 ** 21 + (next32() >>> 11)) / 2 ** 53;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(2_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

const accept: CanvasPixelPredicate = async () => true;

describe('review gaps: the discard and throw paths put the scrolled window back', () => {
  const LOW: PageBox = { x: 20, y: 500, width: 240, height: 180 };
  const lowTarget: CanvasRelativeClip = (box) => viewportClip({ x: box.x + 60, y: box.y + 60, width: 40, height: 30 });

  it('restores the scroll after a DISCARDED capture (not only after an accepted one)', async () => {
    const harness = createHarness({
      box: LOW,
      initialScrollY: 0,
      on: (event, count, state) => {
        if (event === 'afterScreenshot' && count === 1 && state.box) state.box = { ...state.box, y: state.box.y + 1 };
      },
    });
    const predicate = vi.fn(accept);

    await expect(
      waitForCanvasRelativePixels(harness.page, lowTarget, predicate, { timeoutMs: 0, pollIntervalMs: 100 })
    ).rejects.toThrow('after 1 poll (1 capture discarded because the canvas box moved during capture)');

    expect(harness.scroll.scrollRequests().length).toBeGreaterThanOrEqual(2); // scrolled in, then back
    expect(harness.scroll.scrollY()).toBe(0);
    expect(predicate).not.toHaveBeenCalled();
  });

  it('restores the scroll when the box vanishes after a scrolled capture', async () => {
    const harness = createHarness({
      box: LOW,
      initialScrollY: 37,
      on: (event, count, state) => {
        if (event === 'afterScreenshot' && count === 1) state.box = null;
      },
    });

    await expect(waitForCanvasRelativePixels(harness.page, lowTarget, accept, { timeoutMs: 0 })).rejects.toThrow(
      'after 1 poll (1 poll found no measurable canvas box)'
    );
    expect(harness.scroll.scrollRequests().length).toBeGreaterThanOrEqual(2);
    expect(harness.scroll.scrollY()).toBe(37);
  });

  it('restores the scroll when the predicate rejects on a scrolled capture', async () => {
    const harness = createHarness({ box: LOW, initialScrollY: 12 });

    await expect(
      waitForCanvasRelativePixels(harness.page, lowTarget, async () => Promise.reject(new Error('decode failed')))
    ).rejects.toThrow('decode failed');
    expect(harness.scroll.scrollRequests().length).toBeGreaterThanOrEqual(2);
    expect(harness.scroll.scrollY()).toBe(12);
  });

  it('discards a capture that was BOTH scrolled and genuinely moved by 1px (the scroll shift is not a free pass)', async () => {
    const harness = createHarness({
      box: LOW,
      on: (event, count, state) => {
        if (event === 'afterScreenshot' && state.box && count === 1) state.box = { ...state.box, y: state.box.y + 1 };
      },
    });
    const predicate = vi.fn(accept);

    await expect(waitForCanvasRelativePixels(harness.page, lowTarget, predicate, { timeoutMs: 0 })).rejects.toThrow(
      '(1 capture discarded'
    );
    expect(predicate).not.toHaveBeenCalled();
  });
});

describe('review gaps: a box that vanishes on a LATER poll is counted from that poll', () => {
  it('counts every poll, and only the polls that found no box', async () => {
    const harness = createHarness({
      box: { x: 20, y: 40, width: 240, height: 180 },
      on: (event, count, state) => {
        if (event === 'wait' && count === 2) state.box = null;
      },
    });

    await expect(
      waitForCanvasRelativePixels(
        harness.page,
        (box) => viewportClip({ x: box.x, y: box.y, width: 40, height: 30 }),
        async () => false,
        {
          timeoutMs: 250,
          pollIntervalMs: 100,
        }
      )
    ).rejects.toThrow('after 4 polls (2 polls found no measurable canvas box)');
  });
});

describe('review gaps: the 1/64 tolerance on random full-precision scrolled geometries', () => {
  const GEOMETRIES = 150;

  function geometry(index: number): { box: PageBox; offsetY: number; offsetX: number; scrollY: number } {
    const random = makeRandom(1000 + index);
    // Even indexes start from an integer scroll, odd ones from a full-precision fractional scroll.
    const scrollY = index % 2 === 0 ? Math.floor(random() * 200) : random() * 200;
    return {
      scrollY,
      // A page-space box well below the 150px fold so onScreenClip scrolls to an unclamped, non-integer target.
      box: {
        x: 20 + random() * 50,
        y: 300 + random() * 600,
        width: 200 + random() * 100,
        height: 150 + random() * 100,
      },
      offsetY: 50 + random() * 80,
      offsetX: random() * 80,
    };
  }

  it('keeps every unmoved scrolled capture (an exact float comparison rejects roughly a third of these)', async () => {
    const rejected: number[] = [];
    for (let i = 0; i < GEOMETRIES; i++) {
      const { box, offsetX, offsetY, scrollY } = geometry(i);
      const harness = createHarness({ box, initialScrollY: scrollY });
      const resolver: CanvasRelativeClip = (b) =>
        viewportClip({ x: b.x + offsetX, y: b.y + offsetY, width: 40, height: 30 });
      const predicate = vi.fn(accept);
      try {
        await waitForCanvasRelativePixels(harness.page, resolver, predicate, { timeoutMs: 0 });
      } catch {
        rejected.push(i);
      }
      expect(harness.scroll.scrollRequests().length, `geometry ${i} must have scrolled`).toBeGreaterThan(0);
    }
    expect(rejected).toEqual([]);
  });

  it.each([
    ['1/32 px down', { dy: 1 / 32, dx: 0, dw: 0, dh: 0 }],
    ['1/32 px right', { dy: 0, dx: 1 / 32, dw: 0, dh: 0 }],
    ['1/32 px wider', { dy: 0, dx: 0, dw: 1 / 32, dh: 0 }],
    ['1/32 px taller', { dy: 0, dx: 0, dw: 0, dh: 1 / 32 }],
    ['1/32 px up', { dy: -1 / 32, dx: 0, dw: 0, dh: 0 }],
    ['1px down', { dy: 1, dx: 0, dw: 0, dh: 0 }],
  ])('still discards every scrolled capture during which the box moved %s', async (_what, shift) => {
    const kept: number[] = [];
    for (let i = 0; i < GEOMETRIES; i++) {
      const { box, offsetX, offsetY, scrollY } = geometry(i);
      const harness = createHarness({
        box,
        initialScrollY: scrollY,
        on: (event, count, state) => {
          if (event === 'afterScreenshot' && count === 1 && state.box) {
            state.box = {
              x: state.box.x + shift.dx,
              y: state.box.y + shift.dy,
              width: state.box.width + shift.dw,
              height: state.box.height + shift.dh,
            };
          }
        },
      });
      const resolver: CanvasRelativeClip = (b) =>
        viewportClip({ x: b.x + offsetX, y: b.y + offsetY, width: 40, height: 30 });
      const predicate = vi.fn(accept);
      try {
        await waitForCanvasRelativePixels(harness.page, resolver, predicate, { timeoutMs: 0 });
        kept.push(i);
      } catch {
        // discarded, as it must be
      }
      expect(predicate, `geometry ${i}`).not.toHaveBeenCalled();
    }
    expect(kept).toEqual([]);
  });
});
