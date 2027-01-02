import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import sharp from 'sharp';
import type { Locator, Page } from '@playwright/test';
import {
  waitForCanvasPixels,
  waitForCanvasRelativePixels,
  type CanvasPixelPredicate,
  type CanvasRelativeClip,
} from '../canvas-redraw';
import { hasDarkPixels, viewportClip, type BoundingBox, type ViewportClip } from '../canvas-helpers';
import { createScrollModel, type ScrollModel } from './canvas-helpers.fixtures';

/**
 * PEWORK-1071: a canvas-relative wait across a workspace reflow.
 *
 * THE FIXTURE. A virtual page is rendered pixel by pixel from a list of FRAMES. Each frame
 * is a layout: where the workspace canvas box is (PAGE coordinates, CSS px) and which ink
 * rectangles sit on the document, in BOX coordinates — ink is document content, so it moves
 * with the box when the workspace reflows. Every value below is hand-chosen so the expected
 * clips and masks can be written down without running the code under test:
 *
 * - The canvas box is 240x180, exactly 4:3, so the 800x600 document fills it with a zero
 *   letterbox at scale 0.3: the document rect IS the box, in both frames.
 * - Frame A (before the reflow): box at page (120, 40). Frame B (after): box at page (20, 40),
 *   i.e. a 100px reflow to the left, as when a side panel collapses.
 * - The tracked target is box-relative (60, 60, 40x30). So the target clip is viewport
 *   (180, 100, 40x30) in frame A and (80, 100, 40x30) in frame B.
 * - The DISTRACTOR is existing ink at box-relative (70..90, 70..80) + 100 in x, i.e. box (170, 70,
 *   20x10). In frame B that is viewport (190, 110): inside the OLD clip (180..220) AND inside
 *   frame B's document (20..260), so the document mask does not exclude it. In frame A it sits
 *   at viewport (290, 110), outside the frame-A target clip.
 * - The tracked STROKE is ink at box (70, 70, 20x10), drawn only in frame B: viewport (90, 110),
 *   inside the NEW clip only.
 *
 * Background outside the document is a light checker grey (200), the document is white, and
 * ink is black, so `hasDarkPixels` (channels < 60) sees ink and nothing else.
 */

type Rect = { x: number; y: number; width: number; height: number };

interface Frame {
  /** PAGE-coordinate canvas box, or null when the canvas cannot be measured. */
  box: Rect | null;
  /** BOX-relative black ink rectangles on the document. */
  ink: Rect[];
}

type FrameEvent = 'wait' | 'beforeScreenshot' | 'afterScreenshot';

const PAGE_WIDTH = 400;
const PAGE_HEIGHT = 300;
const BOX_A: Rect = { x: 120, y: 40, width: 240, height: 180 };
const BOX_B: Rect = { x: 20, y: 40, width: 240, height: 180 };
const DISTRACTOR: Rect = { x: 170, y: 70, width: 20, height: 10 };
const STROKE: Rect = { x: 70, y: 70, width: 20, height: 10 };

const FRAME_A: Frame = { box: BOX_A, ink: [DISTRACTOR] };
const FRAME_B_WITH_STROKE: Frame = { box: BOX_B, ink: [DISTRACTOR, STROKE] };
const FRAME_B_DISTRACTOR_ONLY: Frame = { box: BOX_B, ink: [DISTRACTOR] };
const FRAME_B_STROKE_ONLY: Frame = { box: BOX_B, ink: [STROKE] };

/** The tracked region, box-relative. A canvas-relative caller's whole contract. */
const target: CanvasRelativeClip = (box) => viewportClip({ x: box.x + 60, y: box.y + 60, width: 40, height: 30 });

/** Hand-derived from the constants above (not from `target`): the clip in each frame. */
const CLIP_A = { x: 180, y: 100, width: 40, height: 30 };
const CLIP_B = { x: 80, y: 100, width: 40, height: 30 };

const darkInMask: CanvasPixelPredicate = (screenshot, mask) => hasDarkPixels(screenshot, mask);

interface ReflowPage {
  page: Page;
  screenshot: Mock<(options: { clip: ViewportClip }) => Promise<Buffer>>;
  boundingBox: Mock<() => Promise<BoundingBox | null>>;
  waitForTimeout: Mock<(ms: number) => Promise<void>>;
  scroll: ScrollModel;
  clips: () => Rect[];
  /** Index of the frame each screenshot rendered, in call order. */
  renderedFrames: () => number[];
}

/**
 * A page whose layout is one of `frames`. `next(event, count)` may move to another frame on
 * an event (count is that event's 1-based occurrence); returning undefined keeps the frame.
 * `scale` is the capture's device pixels per CSS pixel.
 */
function createReflowPage(
  frames: Frame[],
  next: (event: FrameEvent, count: number) => number | undefined = () => undefined,
  options: { scale?: number; viewportHeight?: number; documentHeight?: number; initialScrollY?: number } = {}
): ReflowPage {
  const scale = options.scale ?? 1;
  let frameIndex = 0;
  const counts: Record<FrameEvent, number> = { wait: 0, beforeScreenshot: 0, afterScreenshot: 0 };
  const rendered: number[] = [];
  const fire = (event: FrameEvent) => {
    counts[event] += 1;
    const moved = next(event, counts[event]);
    if (moved !== undefined) frameIndex = moved;
  };
  const scroll = createScrollModel({
    viewportHeight: options.viewportHeight ?? PAGE_HEIGHT,
    viewportWidth: PAGE_WIDTH,
    documentHeight: options.documentHeight ?? PAGE_HEIGHT,
    initialScrollY: options.initialScrollY ?? 0,
  });

  const colourAt = (frame: Frame, pageX: number, pageY: number): number => {
    const box = frame.box;
    if (!box) return 200;
    const inside = (rect: Rect, x: number, y: number) =>
      x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
    if (!inside(box, pageX, pageY)) return 200;
    for (const ink of frame.ink) {
      if (inside(ink, pageX - box.x, pageY - box.y)) return 0;
    }
    return 255;
  };

  const screenshot = vi.fn(async ({ clip }: { clip: ViewportClip }) => {
    fire('beforeScreenshot');
    const frame = frames[frameIndex];
    rendered.push(frameIndex);
    const width = Math.round(clip.width * scale);
    const height = Math.round(clip.height * scale);
    const raw = Buffer.alloc(width * height * 4);
    for (let py = 0; py < height; py++) {
      for (let px = 0; px < width; px++) {
        // Sample at the device pixel's centre, in PAGE coordinates.
        const pageX = clip.x + (px + 0.5) / scale;
        const pageY = clip.y + scroll.scrollY() + (py + 0.5) / scale;
        const value = colourAt(frame, pageX, pageY);
        const offset = (py * width + px) * 4;
        raw[offset] = value;
        raw[offset + 1] = value;
        raw[offset + 2] = value;
        raw[offset + 3] = 255;
      }
    }
    const png = await sharp(raw, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer();
    fire('afterScreenshot');
    return png;
  });

  const boundingBox = vi.fn(async (): Promise<BoundingBox | null> => {
    const box = frames[frameIndex].box;
    // `boundingBox()` is VIEWPORT-relative: the page scroll moves it.
    return box ? { ...box, y: box.y - scroll.scrollY() } : null;
  });
  const waitForTimeout = vi.fn(async (ms: number) => {
    vi.advanceTimersByTime(ms);
    fire('wait');
  });
  const canvasLocator = { boundingBox } as unknown as Locator;
  const workspaceContainer = {
    getAttribute: vi.fn(async (name: string) => {
      if (name === 'data-view-rotation') return '0';
      if (name === 'data-fit-document-width') return '800';
      if (name === 'data-fit-document-height') return '600';
      return null;
    }),
  } as unknown as Locator;
  const page = {
    screenshot,
    waitForTimeout,
    evaluate: scroll.evaluate,
    getByTestId: vi.fn((testId: string) => (testId === 'workspace-container' ? workspaceContainer : canvasLocator)),
  } as unknown as Page;

  return {
    page,
    screenshot: screenshot as unknown as ReflowPage['screenshot'],
    boundingBox,
    waitForTimeout,
    scroll,
    clips: () => screenshot.mock.calls.map(([{ clip }]) => ({ ...clip })),
    renderedFrames: () => rendered,
  };
}

/** Frame A for the first poll, then frame `later` from the first inter-poll wait onwards. */
const reflowAfterFirstPoll = (event: FrameEvent, count: number) => (event === 'wait' && count === 1 ? 1 : undefined);

function spyOn(predicate: CanvasPixelPredicate): Mock<CanvasPixelPredicate> {
  return vi.fn<CanvasPixelPredicate>(predicate);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(2_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('fixture self-check (independent of both waits)', () => {
  it('renders the distractor inside the OLD clip and the stroke only inside the NEW clip after the reflow', async () => {
    const harness = createReflowPage([FRAME_B_WITH_STROKE]);
    const read = async (clip: Rect) => {
      const png = await harness.screenshot({ clip: viewportClip(clip) });
      const document = viewportClip(BOX_B);
      return hasDarkPixels(png, { capture: viewportClip(clip), document });
    };
    expect(await read(CLIP_A)).toBe(true); // the distractor, inside frame B's document
    expect(await read(CLIP_B)).toBe(true); // the stroke

    const strokeless = createReflowPage([FRAME_B_DISTRACTOR_ONLY]);
    const png = await strokeless.screenshot({ clip: viewportClip(CLIP_B) });
    expect(await hasDarkPixels(png, { capture: viewportClip(CLIP_B), document: viewportClip(BOX_B) })).toBe(false);
  });

  it('keeps the frame-A target clip clean, so neither wait can pass on the first poll', async () => {
    const harness = createReflowPage([FRAME_A]);
    const png = await harness.screenshot({ clip: viewportClip(CLIP_A) });
    expect(await hasDarkPixels(png, { capture: viewportClip(CLIP_A), document: viewportClip(BOX_A) })).toBe(false);
  });

  it('derives the target clips the fixture documents', () => {
    expect(target(BOX_A)).toEqual(CLIP_A);
    expect(target(BOX_B)).toEqual(CLIP_B);
  });
});

describe('the legacy by-value clip across a reflow (pinned; the blind spot PEWORK-1071 names)', () => {
  it('FALSE-PASSES on the distractor: the old clip now photographs other ink of the moved document', async () => {
    const harness = createReflowPage([FRAME_A, FRAME_B_DISTRACTOR_ONLY], reflowAfterFirstPoll);
    const clip = target(BOX_A); // measured once, before the reflow, as a by-value caller does
    const predicate = spyOn(darkInMask);

    await expect(
      waitForCanvasPixels(harness.page, clip, predicate, { timeoutMs: 1_000, pollIntervalMs: 100 })
    ).resolves.toBeUndefined();

    // Two polls, both of the frame-A rect; the second "passes" on ink the tracked stroke is not.
    expect(harness.clips()).toEqual([CLIP_A, CLIP_A]);
    expect(harness.screenshot.mock.calls.every(([options]) => options.clip === clip)).toBe(true);
    // The legacy mask is re-measured AFTER the capture, from the current (moved) box.
    expect(predicate.mock.calls[1][1]).toEqual({ capture: CLIP_A, document: BOX_B });
  });

  it('TIMES OUT on the correct second capture when the stroke lands only in the relocated target', async () => {
    const harness = createReflowPage([FRAME_A, FRAME_B_STROKE_ONLY], reflowAfterFirstPoll);

    await expect(
      waitForCanvasPixels(harness.page, target(BOX_A), darkInMask, {
        timeoutMs: 500,
        pollIntervalMs: 100,
        description: 'the stroke',
      })
    ).rejects.toThrow('Canvas did not render the stroke within 500ms after 6 polls');
    expect(new Set(harness.clips().map((clip) => JSON.stringify(clip)))).toEqual(new Set([JSON.stringify(CLIP_A)]));
  });

  it('masks a capture taken mid-reflow with the post-capture box, so a stale capture can still pass', async () => {
    // The box is measured as A, the layout reflows before the pixels are read, and the
    // capture shows frame B. The legacy loop pairs that capture with the box it measures
    // afterwards (B) and accepts the distractor.
    const harness = createReflowPage([FRAME_A, FRAME_B_DISTRACTOR_ONLY], (event, count) =>
      event === 'beforeScreenshot' && count === 1 ? 1 : undefined
    );
    const predicate = spyOn(darkInMask);

    await waitForCanvasPixels(harness.page, target(BOX_A), predicate, { timeoutMs: 1_000, pollIntervalMs: 100 });

    expect(harness.renderedFrames()).toEqual([1]);
    expect(predicate.mock.calls[0][1]).toEqual({ capture: CLIP_A, document: BOX_B });
  });
});

describe('waitForCanvasRelativePixels: box and clip resolved together on every poll', () => {
  it('passes on exactly the correct second capture, reading the relocated target', async () => {
    const harness = createReflowPage([FRAME_A, FRAME_B_WITH_STROKE], reflowAfterFirstPoll);
    const predicate = spyOn(darkInMask);
    const resolver = vi.fn(target);

    await expect(
      waitForCanvasRelativePixels(harness.page, resolver, predicate, { timeoutMs: 1_000, pollIntervalMs: 100 })
    ).resolves.toBeUndefined();

    expect(harness.clips()).toEqual([CLIP_A, CLIP_B]);
    expect(resolver.mock.calls.map(([box]) => box)).toEqual([BOX_A, BOX_B]);
    expect(predicate).toHaveBeenCalledTimes(2);
    // Each capture is masked with the document of the box its clip was derived from.
    expect(predicate.mock.calls.map(([, mask]) => mask)).toEqual([
      { capture: CLIP_A, document: BOX_A },
      { capture: CLIP_B, document: BOX_B },
    ]);
    expect(harness.waitForTimeout.mock.calls).toEqual([[100]]);
  });

  it('does not false-pass on the distractor that now sits in the old clip', async () => {
    const harness = createReflowPage([FRAME_A, FRAME_B_DISTRACTOR_ONLY], reflowAfterFirstPoll);

    await expect(
      waitForCanvasRelativePixels(harness.page, target, darkInMask, {
        timeoutMs: 500,
        pollIntervalMs: 100,
        description: 'the stroke',
      })
    ).rejects.toThrow(/^Canvas did not render the stroke within 500ms after 6 polls$/);
    expect(harness.clips()).toEqual([CLIP_A, CLIP_B, CLIP_B, CLIP_B, CLIP_B, CLIP_B]);
  });

  it('works at a device scale of 2, with the mask in the same capture geometry', async () => {
    const harness = createReflowPage([FRAME_A, FRAME_B_STROKE_ONLY], reflowAfterFirstPoll, { scale: 2 });
    const predicate = spyOn(darkInMask);

    await waitForCanvasRelativePixels(harness.page, target, predicate, { timeoutMs: 1_000, pollIntervalMs: 100 });

    expect(predicate).toHaveBeenCalledTimes(2);
    expect(predicate.mock.calls[1][1]).toEqual({ capture: CLIP_B, document: BOX_B });
  });

  it('resolves the clip from a fresh measurement on every poll, not once', async () => {
    // Three layouts, one per poll: a resolver result cached from any earlier poll reads the wrong place.
    const BOX_C: Rect = { x: 60, y: 40, width: 240, height: 180 };
    const harness = createReflowPage(
      [FRAME_A, FRAME_B_DISTRACTOR_ONLY, { box: BOX_C, ink: [STROKE] }],
      (event, count) => (event === 'wait' ? count : undefined)
    );
    const resolver = vi.fn(target);

    await waitForCanvasRelativePixels(harness.page, resolver, darkInMask, { timeoutMs: 1_000, pollIntervalMs: 100 });

    expect(harness.clips()).toEqual([CLIP_A, CLIP_B, { x: 120, y: 100, width: 40, height: 30 }]);
    expect(resolver).toHaveBeenCalledTimes(3);
  });

  it('hands the resolver a copy, so a resolver that mutates its argument cannot move the stability check', async () => {
    const harness = createReflowPage([FRAME_B_STROKE_ONLY]);
    const mutating: CanvasRelativeClip = (box) => {
      const clip = target(box);
      box.x += 50;
      return clip;
    };
    const predicate = spyOn(darkInMask);

    await waitForCanvasRelativePixels(harness.page, mutating, predicate, { timeoutMs: 300, pollIntervalMs: 100 });

    expect(predicate).toHaveBeenCalledTimes(1);
    expect(predicate.mock.calls[0][1]).toEqual({ capture: CLIP_B, document: BOX_B });
  });

  it('times out with the legacy wording and poll count when nothing ever moves', async () => {
    const harness = createReflowPage([FRAME_A]);

    await expect(
      waitForCanvasRelativePixels(harness.page, target, darkInMask, { timeoutMs: 1_000, pollIntervalMs: 100 })
    ).rejects.toThrow(/^Canvas did not render the expected pixels within 1000ms after 11 polls$/);
    expect(harness.waitForTimeout).toHaveBeenCalledTimes(10);
  });

  it('uses the singular "poll" and the shared defaults', async () => {
    const single = createReflowPage([FRAME_A]);
    await expect(
      waitForCanvasRelativePixels(single.page, target, darkInMask, { timeoutMs: 0, description: 'ink' })
    ).rejects.toThrow(/^Canvas did not render ink within 0ms after 1 poll$/);

    const defaults = createReflowPage([FRAME_A]);
    await expect(waitForCanvasRelativePixels(defaults.page, target, async () => false)).rejects.toThrow(
      'within 15000ms after 151 polls'
    );
    expect(new Set(defaults.waitForTimeout.mock.calls.map(([ms]) => ms))).toEqual(new Set([100]));
  });

  it('propagates a predicate rejection without retrying', async () => {
    const harness = createReflowPage([FRAME_A]);
    const failure = new Error('decode failed');

    await expect(waitForCanvasRelativePixels(harness.page, target, async () => Promise.reject(failure))).rejects.toBe(
      failure
    );
    expect(harness.waitForTimeout).not.toHaveBeenCalled();
  });
});

describe('waitForCanvasRelativePixels: resize mid-capture keeps clip, capture and mask consistent', () => {
  /** The reflow lands between the box measurement and the pixel read of the FIRST poll only. */
  const reflowDuringFirstCapture = (event: FrameEvent, count: number) =>
    event === 'beforeScreenshot' && count === 1 ? 1 : undefined;

  it('discards a capture whose box moved during it, then passes on the next consistent one', async () => {
    const harness = createReflowPage([FRAME_A, FRAME_B_WITH_STROKE], reflowDuringFirstCapture);
    const predicate = spyOn(darkInMask);

    await waitForCanvasRelativePixels(harness.page, target, predicate, { timeoutMs: 1_000, pollIntervalMs: 100 });

    // Poll 1 photographed frame B through the frame-A clip (the distractor!) and was dropped
    // unseen; poll 2 re-measured B and read its own target.
    expect(harness.clips()).toEqual([CLIP_A, CLIP_B]);
    expect(harness.renderedFrames()).toEqual([1, 1]);
    expect(predicate).toHaveBeenCalledTimes(1);
    expect(predicate.mock.calls[0][1]).toEqual({ capture: CLIP_B, document: BOX_B });
  });

  it('never accepts the mid-reflow capture of the distractor, and says why it gave up', async () => {
    const harness = createReflowPage([FRAME_A, FRAME_B_DISTRACTOR_ONLY], reflowDuringFirstCapture);
    const predicate = spyOn(darkInMask);

    await expect(
      waitForCanvasRelativePixels(harness.page, target, predicate, {
        timeoutMs: 300,
        pollIntervalMs: 100,
        description: 'the stroke',
      })
    ).rejects.toThrow(
      /^Canvas did not render the stroke within 300ms after 4 polls \(1 capture discarded because the canvas box moved during capture\)$/
    );
    expect(predicate).toHaveBeenCalledTimes(3);
    expect(
      predicate.mock.calls.every(
        ([, mask]) => JSON.stringify(mask) === JSON.stringify({ capture: CLIP_B, document: BOX_B })
      )
    ).toBe(true);
  });

  it('pluralises the discard count when the layout never settles', async () => {
    // Flip between the two layouts on every capture: no measurement ever matches its capture.
    let flip = 0;
    const harness = createReflowPage([FRAME_A, FRAME_B_WITH_STROKE], (event) =>
      event === 'afterScreenshot' ? (flip = 1 - flip) : undefined
    );
    const predicate = spyOn(darkInMask);

    await expect(
      waitForCanvasRelativePixels(harness.page, target, predicate, { timeoutMs: 200, pollIntervalMs: 100 })
    ).rejects.toThrow('after 3 polls (3 captures discarded because the canvas box moved during capture)');
    expect(predicate).not.toHaveBeenCalled();
  });

  it.each([
    ['only the width', { x: 120, y: 40, width: 300, height: 180 }],
    ['only the height', { x: 120, y: 40, width: 240, height: 220 }],
    ['only the top', { x: 120, y: 45, width: 240, height: 180 }],
    ['the top by exactly 1px (a real move)', { x: 120, y: 41, width: 240, height: 180 }],
    ['the left by exactly 1px (a real move)', { x: 121, y: 40, width: 240, height: 180 }],
  ])('treats a capture during which %s of the box changed as a reflow', async (_what, moved) => {
    // Alternate between frame A and the changed box on every capture: every capture straddles a change.
    let flip = 0;
    const harness = createReflowPage([FRAME_A, { box: moved, ink: [DISTRACTOR] }], (event) =>
      event === 'afterScreenshot' ? (flip = 1 - flip) : undefined
    );
    const predicate = spyOn(async () => true);

    await expect(
      waitForCanvasRelativePixels(harness.page, target, predicate, { timeoutMs: 100, pollIntervalMs: 100 })
    ).rejects.toThrow('after 2 polls (2 captures discarded because the canvas box moved during capture)');
    expect(predicate).not.toHaveBeenCalled();
  });

  it('keeps the capture when the window was already scrolled and the offset is not exactly representable', async () => {
    // A window already scrolled to 237 when the wait starts; the target sits below the fold, so
    // `onScreenClip` scrolls again. `before.y + (captured.y - requested.y)` and the box the page
    // reports afterwards are then equal only up to float rounding, for offsets such as a
    // contain-fit letterbox. None of these captures moved, so none may be discarded.
    const failures: string[] = [];
    for (let i = 0; i < 40; i++) {
      const offset = 50 + i * 0.37 + 1 / 3;
      const low: Frame = { box: { x: 20, y: 450, width: 240, height: 180 }, ink: [] };
      const harness = createReflowPage([low], undefined, {
        viewportHeight: 150,
        documentHeight: 600,
        initialScrollY: 237,
      });
      const resolver: CanvasRelativeClip = (box) =>
        viewportClip({ x: box.x + 60, y: box.y + offset, width: 40, height: 30 });
      const predicate = spyOn(async () => true);
      try {
        await waitForCanvasRelativePixels(harness.page, resolver, predicate, { timeoutMs: 200, pollIntervalMs: 100 });
        expect(harness.scroll.scrollRequests().length).toBeGreaterThan(0);
        expect(harness.scroll.scrollY()).toBe(237);
      } catch (error) {
        failures.push(`offset ${offset}: ${(error as Error).message}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it.each([
    ['just under the 1/64 CSS px tolerance is kept', 1 / 128, 1],
    ['exactly the tolerance is kept', 1 / 64, 1],
    ['just over the tolerance is discarded', 1 / 32, 0],
  ])('pins the tolerance edge: a mid-capture shift %s', async (_what, shift, expectedCalls) => {
    for (const axis of ['x', 'y', 'width', 'height'] as const) {
      const shifted = { ...BOX_A, [axis]: BOX_A[axis] + shift };
      // The box reads A before every capture and the shifted box after it.
      const harness = createReflowPage([FRAME_A, { box: shifted, ink: [DISTRACTOR] }], (event) => {
        if (event === 'afterScreenshot') return 1;
        if (event === 'beforeScreenshot' || event === 'wait') return 0;
        return undefined;
      });
      const predicate = spyOn(async () => true);
      const run = waitForCanvasRelativePixels(harness.page, target, predicate, { timeoutMs: 0, pollIntervalMs: 100 });
      if (expectedCalls === 1) await expect(run, axis).resolves.toBeUndefined();
      else await expect(run, axis).rejects.toThrow('after 1 poll (1 capture discarded');
      expect(predicate, axis).toHaveBeenCalledTimes(expectedCalls);
    }
  });

  it('a page scroll by onScreenClip is not a reflow: the box shifts with the clip and the capture is kept', async () => {
    // A 150px window over a 300px page; the box sits at page y 140, so its target (page y 200..230)
    // is below the fold and `onScreenClip` scrolls it into view before the read.
    const low: Frame = { box: { x: 20, y: 140, width: 240, height: 180 }, ink: [STROKE] };
    const harness = createReflowPage([low], undefined, { viewportHeight: 150, documentHeight: 300 });
    const predicate = spyOn(darkInMask);

    await waitForCanvasRelativePixels(harness.page, target, predicate, { timeoutMs: 300, pollIntervalMs: 100 });

    expect(predicate).toHaveBeenCalledTimes(1);
    const scrolledTo = harness.scroll.scrollRequests()[0].y;
    expect(scrolledTo).toBe(140);
    // Mask and capture are both in the scrolled viewport: clip y = 200 - 140, box y = 140 - 140.
    expect(predicate.mock.calls[0][1]).toEqual({
      capture: { x: 80, y: 60, width: 40, height: 30 },
      document: { x: 20, y: 0, width: 240, height: 180 },
    });
    // ...and the window is put back.
    expect(harness.scroll.scrollY()).toBe(0);
  });
});

describe('waitForCanvasRelativePixels: fixed-viewport control', () => {
  it('a box-independent resolver reads the same viewport rect on every poll, like the legacy wait', async () => {
    const FIXED = viewportClip({ x: 180, y: 100, width: 40, height: 30 });
    const fixed = createReflowPage([FRAME_A, FRAME_B_DISTRACTOR_ONLY], reflowAfterFirstPoll);
    const legacy = createReflowPage([FRAME_A, FRAME_B_DISTRACTOR_ONLY], reflowAfterFirstPoll);
    const fixedPredicate = spyOn(darkInMask);
    const legacyPredicate = spyOn(darkInMask);

    await waitForCanvasRelativePixels(fixed.page, () => FIXED, fixedPredicate, { timeoutMs: 500, pollIntervalMs: 100 });
    await waitForCanvasPixels(legacy.page, FIXED, legacyPredicate, { timeoutMs: 500, pollIntervalMs: 100 });

    // A caller that asks for a fixed VIEWPORT rect gets exactly that rect, before and after the reflow.
    expect(fixed.clips()).toEqual([CLIP_A, CLIP_A]);
    expect(fixed.clips()).toEqual(legacy.clips());
    expect(fixedPredicate.mock.calls.map(([, mask]) => mask)).toEqual(
      legacyPredicate.mock.calls.map(([, mask]) => mask)
    );
  });
});

describe('waitForCanvasRelativePixels: a missing box is retried and never passes', () => {
  const GONE: Frame = { box: null, ink: [] };
  const TIMING = { timeoutMs: 300, pollIntervalMs: 100 };

  it('discards a capture after which the canvas box disappeared, then passes on the next one', async () => {
    const harness = createReflowPage([FRAME_A, GONE, FRAME_B_STROKE_ONLY], (event, count) => {
      if (event === 'afterScreenshot' && count === 1) return 1;
      if (event === 'wait' && count === 1) return 2;
      return undefined;
    });
    const predicate = spyOn(darkInMask);

    await waitForCanvasRelativePixels(harness.page, target, predicate, TIMING);

    // The first capture was never shown to the predicate; the returned box drives the clip and the mask.
    expect(harness.renderedFrames()).toEqual([0, 2]);
    expect(harness.clips()).toEqual([CLIP_A, CLIP_B]);
    expect(predicate).toHaveBeenCalledTimes(1);
    expect(predicate.mock.calls[0][1]).toEqual({ capture: CLIP_B, document: BOX_B });
    expect(harness.waitForTimeout.mock.calls).toEqual([[100]]);
  });

  it('keeps waiting, without capturing, while the box stays missing into the next poll', async () => {
    const harness = createReflowPage([FRAME_A, GONE, FRAME_B_STROKE_ONLY], (event, count) => {
      if (event === 'afterScreenshot' && count === 1) return 1;
      if (event === 'wait' && count === 2) return 2;
      return undefined;
    });
    const resolver = vi.fn(target);

    await waitForCanvasRelativePixels(harness.page, resolver, darkInMask, TIMING);

    expect(harness.renderedFrames()).toEqual([0, 2]);
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(harness.waitForTimeout).toHaveBeenCalledTimes(2);
  });

  it('retries when the canvas has no box on the very first poll', async () => {
    const harness = createReflowPage([GONE, FRAME_B_STROKE_ONLY], reflowAfterFirstPoll);

    await waitForCanvasRelativePixels(harness.page, target, darkInMask, TIMING);

    expect(harness.renderedFrames()).toEqual([1]);
  });

  it('fails within the deadline, without capturing, when the canvas never has a box', async () => {
    const harness = createReflowPage([GONE]);
    const predicate = spyOn(async () => true);
    const resolver = vi.fn(target);

    await expect(
      waitForCanvasRelativePixels(harness.page, resolver, predicate, { ...TIMING, description: 'the stroke' })
    ).rejects.toThrow(
      /^Canvas did not render the stroke within 300ms after 4 polls \(4 polls found no measurable canvas box\)$/
    );
    expect(harness.screenshot).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    expect(predicate).not.toHaveBeenCalled();
  });

  it('reports its own error when a detached canvas keeps the box measurement waiting', async () => {
    const harness = createReflowPage([FRAME_A]);
    // Playwright's behaviour for a locator that matches nothing: wait for the element, then throw.
    harness.boundingBox.mockImplementation(async () => {
      throw Object.assign(new Error('locator.boundingBox: Timeout exceeded'), { name: 'TimeoutError' });
    });

    await expect(waitForCanvasRelativePixels(harness.page, target, async () => true, TIMING)).rejects.toThrow(
      /after 4 polls \(4 polls found no measurable canvas box\)$/
    );
    expect(harness.boundingBox).toHaveBeenCalledWith({ timeout: 1000 });
    expect(harness.screenshot).not.toHaveBeenCalled();
  });

  it('propagates a box measurement failure that is not a timeout', async () => {
    const harness = createReflowPage([FRAME_A]);
    harness.boundingBox.mockRejectedValue(new Error('Target page has been closed'));

    await expect(waitForCanvasRelativePixels(harness.page, target, async () => true, TIMING)).rejects.toThrow(
      'Target page has been closed'
    );
  });

  it('counts moved captures and missing boxes separately when it gives up', async () => {
    const harness = createReflowPage([FRAME_A, FRAME_B_DISTRACTOR_ONLY, GONE], (event, count) => {
      if (event === 'afterScreenshot' && count === 1) return 1;
      if (event === 'afterScreenshot' && count === 2) return 2;
      return undefined;
    });
    const predicate = spyOn(async () => true);

    await expect(
      waitForCanvasRelativePixels(harness.page, target, predicate, { timeoutMs: 200, pollIntervalMs: 100 })
    ).rejects.toThrow(
      'after 3 polls (1 capture discarded because the canvas box moved during capture; ' +
        '2 polls found no measurable canvas box)'
    );
    expect(predicate).not.toHaveBeenCalled();
  });

  it('does not retry a clip the caller cannot build from a measured box', async () => {
    const harness = createReflowPage([FRAME_A]);
    const failure = new Error('invalid clip');

    await expect(
      waitForCanvasRelativePixels(
        harness.page,
        () => {
          throw failure;
        },
        darkInMask,
        TIMING
      )
    ).rejects.toBe(failure);
    expect(harness.screenshot).not.toHaveBeenCalled();
    expect(harness.waitForTimeout).not.toHaveBeenCalled();
  });

  it('says "1 poll" for a single missing box', async () => {
    const harness = createReflowPage([GONE]);

    await expect(waitForCanvasRelativePixels(harness.page, target, darkInMask, { timeoutMs: 0 })).rejects.toThrow(
      'after 1 poll (1 poll found no measurable canvas box)'
    );
  });
});
