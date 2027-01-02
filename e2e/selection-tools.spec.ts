import { expect, type Page, test } from './fixtures/extended-test';
import {
  type BoundingBox,
  type BoundsResult,
  drawLine,
  getColorAtPoint,
  getWorkspaceCanvas,
  hasRedPixels,
  type ImageDataResult,
  loadImageData,
  scanPixelsForBounds,
  screenshotBoundsToCss,
  viewportClip,
  type ViewportClip,
} from './helpers/canvas-helpers';
import { captureCanvasScreenshot } from './helpers/cdp-helpers';
import { hexToRgb, setForegroundColor } from './helpers/color-helpers';
import { waitForCanvasPixels } from './helpers/canvas-redraw';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { committedAntsOutline, hasNoCommittedAnts, readAntRuns, waitForCommittedAnts } from './helpers/selection-ants';
import {
  clickToolButton,
  expectToolSelected,
  navigateAndSelectInFlyout,
  openToolFlyout,
  openToolFlyoutViaKeyboard,
  selectFromFlyout,
} from './helpers/toolbar-helpers';

/*
 * Gesture coordinates in this file are CANVAS-RELATIVE PAGE PIXELS, derived from the
 * workspace canvas box, and never document pixels. The document (800x600) is letterboxed
 * inside that box at whatever scale the viewport implies, and the scale changes with the
 * viewport, so a document coordinate baked in here would silently mean a different point on
 * another host. A page coordinate does not need the scale: the pointer handler converts it
 * with the same contain arithmetic the box was measured against.
 *
 * The places that are genuinely in DOCUMENT space are named as such. The tool's own
 * `Fixed Size` Width/Height fields, which the implementation compares against document
 * pixels. And the ants canvas' backing store, which is sized to the document, so the probe
 * windows handed to `readAntRuns` are document pixels — those go through `antsContentBox`,
 * which applies the same contain fit as the box they were derived from. A CAPTURE's pixel
 * space is a different thing again and goes through `toImagePoint`, which derives its ratio
 * from the DECODED image dimensions — never `devicePixelRatio`.
 */

/** Saturated red: far from the document's white, from the store's initial black, and from every other colour asserted on here, so a wrong answer is unmistakable. */
const KNOWN_RED = '#cc0000';
/** The store's initial foreground. A sampler that reported a transparent pixel as `0,0,0` would produce exactly this, which is what the transparent-pixel test watches for. */
const BLACK = '#000000';
/**
 * A foreground colour deliberately unlike everything the tests paint.
 *
 * The band in these tests is painted with `KNOWN_RED`, which SETS the foreground on the way
 * past — so with no sentinel the swatch already holds the expected answer before the
 * eyedropper is ever clicked, and "the eyedropper set the colour" would pass on a build where
 * it does nothing at all. The sentinel is what makes the change observable. Green is far from
 * the band, from the document's white, and from black, so a wrong answer is unmistakable.
 */
const SENTINEL_FOREGROUND = '#00ff00';
/** Per-channel agreement allowed between a colour this spec measured off a capture and the colour the app reported. The capture round-trip (document -> scaled display -> CDP png -> sharp) and one 8-bit rounding step are the only error sources over a flat interior, and every plausible wrong answer here is more than 100 away on at least one channel. */
const COLOR_CHANNEL_TOLERANCE = 6;
/** How long a negative assertion samples before concluding "never". Every "must not happen" claim in this file is a poll window, not an instant: a commit that is about to be dispatched has not been at the instant after the gesture. */
const NEGATIVE_WINDOW_MS = 1_200;
const NEGATIVE_POLL_MS = 50;
/** Client-side margin added around a small capture so a sample at its exact centre is never on the clip edge, and a 1px capture rounding cannot reach it. */
const PROBE_CLIP_PX = 16;
/** Draw-tool brush width for the specs that need a fat, flat interior to sample and to grow a region from. */
const DRAW_BRUSH_SIZE = 40;
/** The draw tool's default opacity is 0.9, which composites the stroke over the white bedrock; at 1.0 the layer raster and the composite are the same RGB, so a sampled pixel and a sampled layer pixel are the same colour. */
const DRAW_OPACITY = 1;
/** Marquee drag, in canvas-relative page pixels: a 2:1 box, so a locked ratio and a circle constraint are both visibly different from it. */
const MARQUEE_DRAG_LEFT = 0.43;
const MARQUEE_DRAG_TOP = 0.3;
const MARQUEE_DRAG_WIDTH_FRACTION = 0.22;
const MARQUEE_DRAG_HEIGHT_RATIO = 0.5;
/** The lock `Fixed Ratio` is set to for the aspect test. Deliberately neither 1 nor 2:1, so a bar that ignored the field, or a hardcoded square, both fail. */
const FIXED_RATIO_VALUE = '1.5';
/** `Fixed Size` field values in DOCUMENT pixels, which is the space `resolveEllipseRect` reads them in. A large logical test document makes their page-pixel bounds visibly differ from a CSS-pixel interpretation at both viewports. */
const FIXED_SIZE_WIDTH = '90';
const FIXED_SIZE_HEIGHT = '45';
/** Tolerance when matching a committed selection's border bounding box against a rectangle this spec computed in page pixels. The tessellated ellipse's extreme vertices sit exactly on the rectangle, and the only thing that extends past them is the border's own stroke straddling the path: the ants are `LINE_WIDTH`, one CSS px, with a round join, so about half a pixel at the two vertices that point outward. MEASURED off the ants canvas for a 214x107 drag at the suite's 1280x720 window, the four deviations were 0.99, 1.07, 0.25 and 0.22 page px — the round join on the outward pair, and the inward half of the stroke failing to reach the other pair's vertex pixel — so five is under five times the largest. The reader also stopped needing a capture-scale factor: it used to be `this value * image.width / clip.width`, which multiplied a page-pixel tolerance by a ratio of two spaces and bought nothing now that both sides are page pixels. */
const OUTLINE_BOUNDS_TOLERANCE_PX = 5;
/** Radius, in CSS px, of the window scanned for ant pixels when testing whether the border passes through a point. The crawl phase cannot put this window in a gap: `useSelectionMarchingAnts` strokes the path TWICE at the same width, black at the dash offset and white half a dash length along it, so the two passes interleave into continuous coverage and every point along the contour has one of them painted — the earlier 6-on-4-off blue outline it was written for had real gaps, and this has none. Nine either side then covers the 1 CSS px stroke and the rounding of the window's own corners into document pixels. Nine is still nowhere near the ~200px gap between a drag rectangle's corner and the ellipse inscribed in it, so the negative half of the same probe is unaffected. */
const OUTLINE_PROBE_RADIUS_PX = 9;
/** A band is a painted region of `KNOWN_RED`; the predicate is deliberately loose so antialiased edge pixels count as band, which makes the containment assertion below run in the safe direction. */
const isBandPixel = (red: number, green: number, blue: number, alpha: number) =>
  alpha !== 0 && red > green + 30 && red > blue + 30;

type PageRect = { left: number; top: number; width: number; height: number };

/** A page point, for the mouse. */
type PagePoint = { x: number; y: number };

/** Puts the window back at the top of the document. */
async function scrollToTop(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
}

/**
 * The workspace canvas box, measured at a known scroll position.
 *
 * `boundingBox()` is viewport-relative. This helper resets document scroll to zero before
 * measuring, so a prior interaction's scroll position cannot leak into the returned box.
 * Measure again after layout changes, such as opening the options panel, because the
 * canvas may have moved even when scroll is unchanged. The app shell no longer scrolls at
 * document level (see `e2e/OPEN_PROBLEMS.md`).
 *
 * This is also the OPEN_PROBLEMS re-measure rule, for the same reason: the options panel
 * lands in the toolbar row and the canvas box is only valid after it has settled.
 */
async function measureCanvas(page: Page): Promise<BoundingBox> {
  await scrollToTop(page);
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('the workspace canvas has no box');
  return box;
}

/** Canvas-relative page pixels, converted to an absolute page point. */
function inCanvas(box: BoundingBox, rect: PageRect): PageRect {
  return { left: box.x + rect.left, top: box.y + rect.top, width: rect.width, height: rect.height };
}

/**
 * A capture clip, in absolute page pixels, around a canvas-relative rectangle.
 *
 * `page.screenshot({ clip })` only covers the viewport intersection. When the workspace
 * canvas box extends beyond the viewport, a clip spanning the whole box would include
 * offscreen area. Every clip here is therefore built from a rectangle this spec chose to
 * be in view, not from the whole box.
 */
function clipAround(box: BoundingBox, rect: PageRect, margin: number): ViewportClip {
  const absolute = inCanvas(box, rect);
  const left = Math.round(absolute.left - margin);
  const top = Math.round(absolute.top - margin);
  return viewportClip({
    x: left,
    y: top,
    width: Math.round(absolute.width + margin * 2),
    height: Math.round(absolute.height + margin * 2),
  });
}

/**
 * A capture clip over the whole VISIBLE part of the workspace canvas.
 *
 * When the canvas extends beyond Playwright's viewport, a clip spanning the whole box
 * includes offscreen area; screenshot capture returns only the viewport intersection.
 * Both readings needed by the quick selection tests — the painted band and the stroke to
 * brush over it — come from ONE capture. It is wide enough that a region which grew out of
 * the band is read at its real size, rather than landing outside the capture entirely.
 */
async function visibleCanvasClip(page: Page, box: BoundingBox): Promise<ViewportClip> {
  const viewportHeight = await page.evaluate(() => window.innerHeight);
  return viewportClip({
    x: Math.round(box.x),
    y: Math.round(box.y),
    width: Math.round(box.width),
    height: Math.round(Math.max(0, Math.min(box.height, viewportHeight - box.y))),
  });
}

/**
 * Converts an ABSOLUTE page point into a capture's own pixel space.
 *
 * `image.width / clip.width` is the capture's scale, and the ratio comes from the decoded
 * image dimensions rather than from `devicePixelRatio`: capture scale and rounding break that
 * assumption, which is the single rule `screenshot-scale.ts` exists to enforce. The clip
 * origin is subtracted first, so a caller can hand over a page coordinate it already has
 * (a canvas-box measurement) without having to re-derive where the capture started.
 */
function toImagePoint(image: { width: number; height: number }, clip: ViewportClip, pagePoint: PagePoint): PagePoint {
  return {
    x: ((pagePoint.x - clip.x) * image.width) / clip.width,
    y: ((pagePoint.y - clip.y) * image.height) / clip.height,
  };
}

type Channels = { red: number; green: number; blue: number };

const channelsFromHex = (hex: string): Channels => {
  const { r, g, b } = hexToRgb(hex);
  return { red: r, green: g, blue: b };
};

/** Largest absolute per-channel difference between two colours. */
function channelDelta(measured: Channels, reference: Channels): number {
  return Math.max(
    Math.abs(measured.red - reference.red),
    Math.abs(measured.green - reference.green),
    Math.abs(measured.blue - reference.blue)
  );
}

/**
 * Samples a predicate repeatedly and reports whether it was EVER true.
 *
 * `expect.poll` returns on the first match, so it can express "this happened" and never
 * "this never happened" — and every negative assertion here is the second shape: a gesture
 * that must not commit, a swatch that must not fall back to black. A single instant read
 * would pass on a run where the event had not been dispatched yet.
 */
async function neverHappened(page: Page, read: () => Promise<boolean>, windowMs: number): Promise<boolean> {
  const deadline = Date.now() + windowMs;
  for (;;) {
    if (await read()) return false;
    if (Date.now() >= deadline) return true;
    await page.waitForTimeout(NEGATIVE_POLL_MS);
  }
}

/** Presses, drags and releases on the canvas, optionally with modifier keys held throughout. */
async function dragOnCanvas(
  page: Page,
  from: PagePoint,
  to: PagePoint,
  { steps = 1, modifiers = [] as ('Shift' | 'Alt')[] } = {}
): Promise<void> {
  for (const modifier of modifiers) await page.keyboard.down(modifier);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps });
  await page.mouse.up();
  for (const modifier of [...modifiers].reverse()) await page.keyboard.up(modifier);
}

const marqueeRect = (box: BoundingBox): PageRect => {
  const width = Math.round(box.width * MARQUEE_DRAG_WIDTH_FRACTION);
  return {
    left: Math.round(box.width * MARQUEE_DRAG_LEFT),
    top: Math.round(box.height * MARQUEE_DRAG_TOP),
    width,
    height: Math.round(width * MARQUEE_DRAG_HEIGHT_RATIO),
  };
};

const marqueeTopLeft = (box: BoundingBox, rect: PageRect): PagePoint => {
  const absolute = inCanvas(box, rect);
  return { x: absolute.left, y: absolute.top };
};
const marqueeBottomRight = (box: BoundingBox, rect: PageRect): PagePoint => {
  const absolute = inCanvas(box, rect);
  return { x: absolute.left + rect.width, y: absolute.top + rect.height };
};

/** A committed selection's border bounding box, in PAGE pixels: what `committedAntsOutline` returns. */
type CommittedBounds = { left: number; top: number; right: number; bottom: number };

/**
 * The committed selection's border bounds in page pixels, read at a known scroll position.
 *
 * A committed selection is drawn ONLY on `[data-testid="selection-ants-canvas"]`: `drawSelectionOutline`
 * is gone, both of these tools' tool areas now paint nothing on `tool-overlay-canvas` for a committed
 * selection, and the ants trace the same contour the blue dashed outline traced. So this is the one
 * reading that distinguishes a committed selection from the draft preview still under the pointer.
 *
 * The scroll is `measureCanvas`'s precondition rather than politeness: Playwright's `boundingBox()` is
 * viewport-relative and so is the `getBoundingClientRect()` the ants canvas is measured with, so the two
 * sides of every comparison below are the same page coordinates only while both were taken at the same
 * scroll — which is exactly what the old screenshot reader had to do for the same reason.
 */
async function committedOutline(page: Page): Promise<CommittedBounds | null> {
  await scrollToTop(page);
  return committedAntsOutline(page);
}

/** Whether a committed selection's border is on the ants canvas at all. */
const antsPainted = async (page: Page): Promise<boolean> => (await committedOutline(page)) !== null;

async function expectRectangularContour(page: Page, bounds: CommittedBounds): Promise<void> {
  const frame = await antsContentBox(page);
  const corners: Array<[string, PagePoint]> = [
    ['top-left', { x: bounds.left, y: bounds.top }],
    ['top-right', { x: bounds.right, y: bounds.top }],
    ['bottom-left', { x: bounds.left, y: bounds.bottom }],
    ['bottom-right', { x: bounds.right, y: bounds.bottom }],
  ];
  const edgeSamples: Array<[string, PagePoint]> = [];
  for (const fraction of [0.25, 0.5, 0.75]) {
    const x = bounds.left + outlineWidth(bounds) * fraction;
    const y = bounds.top + outlineHeight(bounds) * fraction;
    edgeSamples.push(
      [`top edge at ${fraction}`, { x, y: bounds.top }],
      [`bottom edge at ${fraction}`, { x, y: bounds.bottom }],
      [`left edge at ${fraction}`, { x: bounds.left, y }],
      [`right edge at ${fraction}`, { x: bounds.right, y }]
    );
  }
  for (const [name, point] of [...corners, ...edgeSamples]) {
    const radius = 3;
    const windowOrigin = { x: point.x - radius, y: point.y - radius };
    expect
      .soft(await hasAntsNear(page, frame, windowOrigin, radius), `${name} should be on the rectangular contour`)
      .toBe(true);
  }
}

const outlineWidth = (bounds: CommittedBounds) => bounds.right - bounds.left;
const outlineHeight = (bounds: CommittedBounds) => bounds.bottom - bounds.top;
const outlineAspect = (bounds: CommittedBounds) => outlineWidth(bounds) / outlineHeight(bounds);
const outlineCenter = (bounds: CommittedBounds): PagePoint => ({
  x: (bounds.left + bounds.right) / 2,
  y: (bounds.top + bounds.bottom) / 2,
});

/** The contain fit on the ants canvas: CSS px per document px on each axis, and its content origin. */
type AntsContentBox = { scaleX: number; scaleY: number; left: number; top: number };

/**
 * The canvas uses `object-contain`, so the browser fits its DPR-scaled backing dimensions inside the
 * element's CSS rect. Convert that fit back to logical document pixels; using only the logical
 * dimensions would miss the subpixel aspect-ratio change when backing dimensions are rounded.
 *
 * `committedOutline` maps a border OUT of the backing store into page pixels, while `readAntRuns` takes
 * its window IN document pixels, so a probe placed at a page point needs this to go the other way. It is
 * the same `object-contain` arithmetic `committedAntsOutline` applies, inverted and spelled out here
 * rather than imported, because the helper module exports only the forward direction of it.
 */
async function antsContentBox(page: Page): Promise<AntsContentBox> {
  await scrollToTop(page);
  return page.getByTestId('selection-ants-canvas').evaluate((element) => {
    if (!(element instanceof window.HTMLCanvasElement)) {
      throw new Error('antsContentBox: the ants canvas is not an HTMLCanvasElement');
    }
    const workspace = element.closest<HTMLElement>('[data-testid="workspace-container"]');
    if (!workspace) throw new Error('antsContentBox: no workspace container contains the ants canvas');
    const documentWidthAttribute = workspace.getAttribute('data-fit-document-width');
    const documentHeightAttribute = workspace.getAttribute('data-fit-document-height');
    const documentWidth = Number(documentWidthAttribute);
    const documentHeight = Number(documentHeightAttribute);
    if (
      documentWidthAttribute === null ||
      documentHeightAttribute === null ||
      !Number.isFinite(documentWidth) ||
      documentWidth <= 0 ||
      !Number.isFinite(documentHeight) ||
      documentHeight <= 0
    ) {
      throw new Error('antsContentBox: workspace document dimensions are missing or invalid');
    }
    const rect = element.getBoundingClientRect();
    if (!Number.isFinite(rect.width) || rect.width <= 0 || !Number.isFinite(rect.height) || rect.height <= 0) {
      throw new Error('antsContentBox: the ants canvas has no measurable content box');
    }
    if (
      !Number.isFinite(element.width) ||
      element.width <= 0 ||
      !Number.isFinite(element.height) ||
      element.height <= 0
    ) {
      throw new Error('antsContentBox: the ants canvas has no valid backing dimensions');
    }
    const backingScale = Math.min(rect.width / element.width, rect.height / element.height);
    const scaleX = (backingScale * element.width) / documentWidth;
    const scaleY = (backingScale * element.height) / documentHeight;
    if (!Number.isFinite(scaleX) || scaleX <= 0 || !Number.isFinite(scaleY) || scaleY <= 0) {
      throw new Error('antsContentBox: invalid document-to-page scale');
    }
    return {
      scaleX,
      scaleY,
      left: rect.left + (rect.width - element.width * backingScale) / 2,
      top: rect.top + (rect.height - element.height * backingScale) / 2,
    };
  });
}

/**
 * Whether any ant pixel lies within `radiusPx` of a page point, read off the ants canvas itself.
 *
 * The radius is in CSS px and is divided by the fit on the way in, because a screen-space radius is what
 * `OUTLINE_PROBE_RADIUS_PX` has always been: the blue outline it was written for was measured in capture
 * pixels, which are that capture's own scale times the page. A screenshot cannot make this read at all —
 * the ants are black and white, which are the document's own two colours, so only the canvas' own backing
 * store distinguishes a border the app painted from a dark pixel of the picture under it.
 */
async function hasAntsNear(page: Page, frame: AntsContentBox, point: PagePoint, radiusPx: number): Promise<boolean> {
  const radiusX = radiusPx / frame.scaleX;
  const radiusY = radiusPx / frame.scaleY;
  const runs = await readAntRuns(
    page,
    {
      x: (point.x - frame.left) / frame.scaleX,
      y: (point.y - frame.top) / frame.scaleY,
      width: radiusX * 2,
      height: radiusY * 2,
    },
    'row'
  );
  return runs.some((line) => line.length > 0);
}

const marqueeBar = (page: Page) => page.getByRole('combobox', { name: 'Style' });
const quickSelectionBar = (page: Page) => page.getByRole('slider', { name: 'Size', exact: true });

async function selectEllipticalMarqueeFromSidebar(page: Page): Promise<void> {
  await openToolFlyout(page, 'rectangular-selection');
  await selectFromFlyout(page, { toolName: 'elliptical-selection', label: 'Elliptical Marquee Tool' });
  await expect(marqueeBar(page)).toBeVisible();
}

async function selectQuickSelectionFromSidebar(page: Page): Promise<void> {
  await openToolFlyout(page, 'magic-wand');
  await selectFromFlyout(page, { toolName: 'quick-selection', label: 'Quick Selection Tool' });
  await expect(quickSelectionBar(page)).toBeVisible();
}

async function selectMagicWandFromSidebar(page: Page): Promise<void> {
  await clickToolButton(page, 'magic-wand');
  await expect(page.locator('#magic-wand-tolerance')).toBeVisible();
}

/**
 * Paints a horizontal `KNOWN_RED` band and returns the canvas-relative rectangle it should
 * occupy, so a caller can place a later gesture on the measured band rather than on the
 * rectangle it hoped for.
 */
async function paintRedBand(page: Page): Promise<PageRect> {
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, KNOWN_RED, true);
  // Both sliders are filled before the box is measured: a `fill()` scrolls its input into
  // view, so measuring in between would capture a scrolled, stale box.
  await page.getByRole('slider', { name: /^Opacity/ }).fill(String(DRAW_OPACITY));
  await page.getByRole('slider', { name: /^Size/ }).fill(String(DRAW_BRUSH_SIZE));
  const drawBox = await measureCanvas(page);
  const rect: PageRect = {
    left: Math.round(drawBox.width * 0.35),
    top: Math.round(drawBox.height * 0.36),
    width: Math.round(drawBox.width * 0.3),
    height: 0,
  };
  await drawLine(page, drawBox, rect.left, rect.top, rect.left + rect.width, rect.top, { steps: 12 });
  // The clip only has to contain the band for the redraw wait; its extent is what the
  // measured band bounds are compared against, and an undersized clip would cut the ends off.
  const clip = clipAround(drawBox, { ...rect, height: DRAW_BRUSH_SIZE }, 40);
  await waitForCanvasPixels(page, clip, hasRedPixels, { description: 'the red band' });
  return { ...rect, height: DRAW_BRUSH_SIZE };
}

/** Draws a diagonal band, whose layer bounding box then has transparent interior corners to sample. */
async function paintRedDiagonal(page: Page): Promise<PageRect> {
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, KNOWN_RED, true);
  await page.getByRole('slider', { name: /^Opacity/ }).fill(String(DRAW_OPACITY));
  const drawBox = await measureCanvas(page);
  const start = { left: Math.round(drawBox.width * 0.3), top: Math.round(drawBox.height * 0.28) };
  const reach = Math.round(Math.min(drawBox.width, drawBox.height) * 0.18);
  await drawLine(page, drawBox, start.left, start.top, start.left + reach, start.top + reach, { steps: 12 });
  const rect = { left: start.left, top: start.top, width: reach, height: reach };
  const clip = clipAround(drawBox, rect, 40);
  await waitForCanvasPixels(page, clip, hasRedPixels, { description: 'the red diagonal' });
  return rect;
}

const bandBoundsIn = async (image: ImageDataResult): Promise<BoundsResult> => scanPixelsForBounds(image, isBandPixel);

async function foregroundHex(page: Page): Promise<string> {
  return page.getByTestId('foreground-color-input').inputValue();
}

/** The colour of one capture pixel, read through the shared `getColorAtPoint` sampler. */
async function pixelColourAt(image: ImageDataResult, x: number, y: number): Promise<Channels | null> {
  return getColorAtPoint(image, x, y, 0);
}

test.describe('Eyedropper', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('the eyedropper sets the foreground to the colour of the pixel under the click', async ({ page }, testInfo) => {
    const band = await paintRedBand(page);
    const bandBox = await measureCanvas(page);
    const probe = {
      x: bandBox.x + band.left + band.width / 2,
      y: bandBox.y + band.top,
    };

    // The colour the eyedropper is expected to report is MEASURED here, not assumed: the
    // band is sampled off a capture, so the later assertion compares the app's answer
    // against an independent reading of the same pixel rather than against a constant this
    // spec wrote down.
    const probeClip = viewportClip({
      x: Math.round(probe.x - PROBE_CLIP_PX),
      y: Math.round(probe.y - PROBE_CLIP_PX),
      width: PROBE_CLIP_PX * 2,
      height: PROBE_CLIP_PX * 2,
    });
    await waitForCanvasPixels(page, probeClip, hasRedPixels, { description: 'the red band under the probe' });
    const image = await loadImageData(await captureCanvasScreenshot(page, probeClip, testInfo, 'eyedropper-source'));
    const probeImagePoint = toImagePoint(image, probeClip, probe);
    const measured = await pixelColourAt(image, Math.round(probeImagePoint.x), Math.round(probeImagePoint.y));
    expect.soft(measured, 'the painted band should be readable at the probe point').not.toBeNull();
    expect
      .soft(
        channelDelta(measured!, channelsFromHex(KNOWN_RED)) <= COLOR_CHANNEL_TOLERANCE,
        `measured ${JSON.stringify(measured)} should be within ${COLOR_CHANNEL_TOLERANCE} per channel of ${KNOWN_RED}`
      )
      .toBe(true);

    await clickToolButton(page, 'eyedropper');
    // The eyedropper's bar is a real panel, not the `PlaceholderTool` the other unimplemented
    // tools render, so the signal that the tool is active is its own Sample Size select.
    await expect(page.getByRole('combobox', { name: 'Sample Size' })).toBeVisible();
    // Put a colour on the swatch that the band cannot produce, so a later read of the
    // band colour is evidence the click did something rather than a restatement of the
    // colour the band was painted with.
    await setForegroundColor(page, SENTINEL_FOREGROUND, true);
    await page.mouse.click(probe.x, probe.y);

    const reported = await foregroundHex(page);
    const reportedColour = channelsFromHex(reported);
    expect.soft(reported, 'the eyedropper should have moved the swatch off the sentinel').not.toBe(SENTINEL_FOREGROUND);
    expect
      .soft(
        channelDelta(reportedColour, channelsFromHex(KNOWN_RED)) <= COLOR_CHANNEL_TOLERANCE,
        `foreground ${reported} should be within ${COLOR_CHANNEL_TOLERANCE} per channel of ${KNOWN_RED}`
      )
      .toBe(true);
    expect
      .soft(
        channelDelta(reportedColour, measured!) <= COLOR_CHANNEL_TOLERANCE,
        `foreground ${reported} should match the independently measured ${JSON.stringify(measured)}`
      )
      .toBe(true);
  });

  test('the eyedropper samples the composite, so a transparent part of the draw layer reads through to the base', async ({
    page,
  }) => {
    const diagonal = await paintRedDiagonal(page);
    const bandBox = await measureCanvas(page);
    const inside = inCanvas(bandBox, diagonal);
    const centre = { x: inside.left + inside.width / 2, y: inside.top + inside.height / 2 };
    // The draw tool's layer is a tight bounding box around the stroke, so a point just inside the
    // box's top-right corner is inside the LAYER and far off the stroke.
    const transparent = { x: inside.left + inside.width - 3, y: inside.top + 3 };

    await clickToolButton(page, 'eyedropper');
    await expect(page.getByRole('combobox', { name: 'Sample Size' })).toBeVisible();

    // The composited canvas is what the eyedropper reads, and the document's bedrock layer is
    // opaque, so there is no fully transparent composite pixel to sample anywhere in this app
    // today. This test used to assert the opposite — that a click there changes nothing — which
    // is only true of an eyedropper that samples the ACTIVE LAYER. The production one samples the
    // composite, which is Photoshop's default (`Sample: All Layers`), and there is no
    // hide-layer control with which to build a transparent composite in the first place.
    //
    // What IS reachable, and what this pins now: the click samples whatever the user can
    // actually see at that point. The stale-sentinel and the store's black initial value are both
    // excluded, because either would mean the tool reported a colour it did not read.
    await setForegroundColor(page, SENTINEL_FOREGROUND, true);
    await page.mouse.click(centre.x, centre.y);
    await expect
      .poll(async () => (await foregroundHex(page)) === KNOWN_RED, {
        message: 'the opaque sample should set the foreground off the sentinel',
      })
      .toBe(true);

    await setForegroundColor(page, SENTINEL_FOREGROUND, true);
    await page.mouse.click(transparent.x, transparent.y);
    await expect
      .poll(async () => (await foregroundHex(page)) !== SENTINEL_FOREGROUND, {
        message: 'the composite sample should read through the transparent part of the draw layer',
      })
      .toBe(true);
    expect(await foregroundHex(page)).not.toBe(BLACK);

    // The guard that a truly transparent composite would need — `EyedropperToolArea` reads the
    // sampled pixel's alpha and dispatches nothing when it is 0 — cannot be reached through this
    // UI, because no control makes the composite transparent. It is pinned directly instead, by
    // `src/components/Main/__tests__/EyedropperToolArea.test.tsx`, which builds a transparent
    // pixel in the fixture and asserts no `SET_COLOR` is dispatched.
  });

  test('the eyedropper is reachable with the I shortcut', async ({ page }) => {
    await page.keyboard.press('i');
    // The eyedropper's bar is a real panel, not the `PlaceholderTool` the other unimplemented
    // tools render, so the signal that the tool is active is its own Sample Size select.
    await expect(page.getByRole('combobox', { name: 'Sample Size' })).toBeVisible();
  });

  test('the eyedropper is reachable from its own sidebar tile', async ({ page }) => {
    // The window is NOT grown, and the test's NAME is why that is worth saying: it is about the
    // eyedropper's OWN tile, and at the suite's 1280x720 the rail fills its slot with whole rows,
    // so its seven visible tiles are its first seven groups and the eyedropper is the fifth of
    // those seven. Measured by `e2e/toolbar-fit.spec.ts`, which sweeps the heights: 720 shows
    // seven tool tiles, leaving 40px of the slot that no whole row fits in.
    //
    // The window used to be grown to 900, because the budget reserved a fifth of the slot, only
    // four tiles fit at 720, and the collapse is a suffix, so the fifth group was already gone
    // while `toBeVisible` was still a correct assertion about a tile that is correctly absent —
    // it failed as "element not found" against a test id that was right.
    //
    // What this pins now is the DEFAULT window rather than a grown one, and that is the whole
    // difference between the two forms. A rail that stopped filling its slot again — a fraction
    // back in the budget, or rows accepted other than whole — would fold the fifth group away at
    // 720 and fail here by name. A viewport the test grows for itself cannot catch that at all,
    // because the growth is the only reason the tile is there.
    await expect(page.getByTestId('tool-button-eyedropper')).toBeVisible();
    await clickToolButton(page, 'eyedropper');
    // The eyedropper's bar is a real panel, not the `PlaceholderTool` the other unimplemented
    // tools render, so the signal that the tool is active is its own Sample Size select.
    await expect(page.getByRole('combobox', { name: 'Sample Size' })).toBeVisible();
  });
});

test.describe('Elliptical marquee', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('an elliptical marquee drag commits exactly one selection', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);

    // Many pointer moves, because "one commit per gesture" is only a claim if the drag is
    // long enough that a per-move commit would have left several entries behind.
    await dragOnCanvas(page, marqueeTopLeft(box, rect), marqueeBottomRight(box, rect), { steps: 20 });
    await waitForCommittedAnts(page, 'the committed selection border after the drag');
    await expect(page.getByTestId('undo-button')).toBeEnabled();

    await page.getByTestId('undo-button').click();
    expect
      .soft(
        await neverHappened(page, () => antsPainted(page), NEGATIVE_WINDOW_MS),
        'one undo must remove the whole selection, which it cannot if the drag committed per pointer move'
      )
      .toBe(true);
    await expect(page.getByTestId('undo-button')).toBeDisabled();
  });

  test('Space repositions a live elliptical marquee before size adjustment resumes', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    const start = marqueeTopLeft(box, rect);
    const end = marqueeBottomRight(box, rect);
    const pan = { x: 26, y: 18 };
    const resize = { x: 34, y: 22 };

    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 8 });
    await page.keyboard.down('Space');
    await page.mouse.move(end.x + pan.x, end.y + pan.y, { steps: 8 });
    await page.keyboard.up('Space');
    await page.mouse.move(end.x + pan.x + resize.x, end.y + pan.y + resize.y, { steps: 8 });
    await page.mouse.up();

    await waitForCommittedAnts(page, 'the repositioned elliptical marquee');
    const outline = await committedOutline(page);
    expect(outline).not.toBeNull();
    expect(Math.abs(outline!.left - (start.x + pan.x))).toBeLessThanOrEqual(OUTLINE_BOUNDS_TOLERANCE_PX);
    expect(Math.abs(outline!.top - (start.y + pan.y))).toBeLessThanOrEqual(OUTLINE_BOUNDS_TOLERANCE_PX);
    expect(Math.abs(outline!.right - (end.x + pan.x + resize.x))).toBeLessThanOrEqual(OUTLINE_BOUNDS_TOLERANCE_PX);
    expect(Math.abs(outline!.bottom - (end.y + pan.y + resize.y))).toBeLessThanOrEqual(OUTLINE_BOUNDS_TOLERANCE_PX);
    await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-view-pan-x', '0');
    await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-view-pan-y', '0');
  });

  test('Space activates Hand after an unchanged selection drag releases ownership', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    await dragOnCanvas(page, marqueeTopLeft(box, rect), marqueeBottomRight(box, rect), { steps: 8 });
    await waitForCommittedAnts(page, 'the selection used for the no-op drag');
    const before = await committedOutline(page);

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.keyboard.down('Space');
    await page.mouse.up();
    await expect(page.getByTestId('hand-tool-area')).toBeVisible();
    await page.keyboard.up('Space');
    await expect(page.getByTestId('hand-tool-area')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'elliptical-selection tool options' })).toBeVisible();
    await expectToolSelected(page, 'elliptical-selection');

    await waitForCommittedAnts(page, 'the unchanged selection after returning from Hand');
    expect(await committedOutline(page)).toEqual(before);
  });

  test('the committed elliptical marquee is an ellipse inscribed in the drag, not the drag itself', async ({
    page,
  }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);

    await dragOnCanvas(page, marqueeTopLeft(box, rect), marqueeBottomRight(box, rect), { steps: 12 });
    await waitForCommittedAnts(page, 'the committed elliptical border');
    const outline = await committedOutline(page);
    expect.soft(outline, 'the drag should have committed a border').not.toBeNull();

    const absolute = inCanvas(box, rect);

    // Inscribed: every extreme vertex of the tessellated ellipse sits on the drag rectangle.
    expect.soft(Math.abs(outline!.left - absolute.left) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'outline left').toBe(true);
    expect.soft(Math.abs(outline!.top - absolute.top) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'outline top').toBe(true);
    expect
      .soft(Math.abs(outline!.right - (absolute.left + rect.width)) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'outline right')
      .toBe(true);
    expect
      .soft(Math.abs(outline!.bottom - (absolute.top + rect.height)) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'outline bottom')
      .toBe(true);

    // Round, not rectangular: an axis-aligned rectangle border of the same box would carry ant pixels
    // through all four corners, and an inscribed ellipse carries none there while still passing through
    // the middle of all four edges. The ants now draw this border, so all three probes read it off their
    // own canvas — the tool overlay holds nothing at all once the drag is committed.
    const frame = await antsContentBox(page);
    expect
      .soft(
        await hasAntsNear(page, frame, { x: absolute.left, y: absolute.top }, OUTLINE_PROBE_RADIUS_PX),
        'the drag rectangle corner should be outside an inscribed ellipse'
      )
      .toBe(false);
    expect
      .soft(
        await hasAntsNear(
          page,
          frame,
          { x: absolute.left, y: absolute.top + rect.height / 2 },
          OUTLINE_PROBE_RADIUS_PX
        ),
        'the middle of the drag rectangle left edge should be on the ellipse'
      )
      .toBe(true);
    expect
      .soft(
        await hasAntsNear(page, frame, { x: absolute.left + rect.width / 2, y: absolute.top }, OUTLINE_PROBE_RADIUS_PX),
        'the middle of the drag rectangle top edge should be on the ellipse'
      )
      .toBe(true);
  });

  test('the Style select swaps which fields the elliptical marquee bar renders', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const style = marqueeBar(page);
    const ratio = page.getByRole('spinbutton', { name: 'Ratio' });
    const width = page.getByRole('spinbutton', { name: 'Width' });
    const height = page.getByRole('spinbutton', { name: 'Height' });

    // Located by accessible role and name because the options bar carries no data-testid.
    // `toBeHidden` is the assertion for a field that must NOT be rendered: a greyed-out
    // field would claim a control the tool is not reading.
    await expect(style).toBeVisible();
    await expect(ratio).toBeHidden();
    await expect(width).toBeHidden();
    await expect(height).toBeHidden();

    await style.selectOption('fixed-ratio');
    await expect(ratio).toBeVisible();
    await expect(width).toBeHidden();
    await expect(height).toBeHidden();

    await style.selectOption('fixed-size');
    await expect(width).toBeVisible();
    await expect(height).toBeVisible();
    await expect(ratio).toBeHidden();
  });

  test('a fixed-ratio elliptical marquee locks the committed aspect to the Ratio field', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const style = marqueeBar(page);
    await style.selectOption('fixed-ratio');
    const ratio = page.getByRole('spinbutton', { name: 'Ratio' });
    await expect(ratio).toBeVisible();
    await ratio.fill(FIXED_RATIO_VALUE);
    await expect(ratio).toHaveValue(FIXED_RATIO_VALUE);

    // Re-measured after the options panel opened, for the reason `measureCanvas` documents.
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);

    await dragOnCanvas(page, marqueeTopLeft(box, rect), marqueeBottomRight(box, rect), { steps: 12 });
    await waitForCommittedAnts(page, 'the committed border after the locked drag');
    const outline = await committedOutline(page);
    expect.soft(outline, 'the locked drag should have committed a border').not.toBeNull();

    const dragAspect = rect.width / rect.height;
    expect
      .soft(dragAspect, 'the drag itself is deliberately not the locked ratio')
      .not.toBeCloseTo(Number(FIXED_RATIO_VALUE), 1);
    // The WIDTH, and it is the assertion that says which side the ratio grew. Both
    // readings produce the same aspect, so the aspect alone cannot tell them apart, and
    // `applyRatio` preserves the width only on the branch a drag WIDER than the ratio
    // takes: `width / height > ratio ? { width, height: width / ratio }`. So the premise
    // this test leans on is `dragAspect > FIXED_RATIO_VALUE`, and it is asserted rather
    // than assumed — `not.toBeCloseTo(1.5, 1)` only rules out 1.5 to within 0.05, so a
    // 1.4 drag would satisfy it, take the OTHER branch, grow the width, and be rejected
    // by the width check below as a false failure rather than as a real one.
    expect
      .soft(
        dragAspect,
        `this test reads the width as the preserved side, which needs a drag wider than ${FIXED_RATIO_VALUE}`
      )
      .toBeGreaterThan(Number(FIXED_RATIO_VALUE));
    // Under that premise the committed width is the drag's own width: the ratio grew the
    // height from `width / 1.5` up to it. The height check below already rules out a
    // commit that shrank the long side, because that leaves the height AT the drag's; what
    // the width adds is exact preservation rather than a direction, so a commit that grew
    // BOTH sides — which the height check reads as a pass — is rejected here.
    expect
      .soft(
        Math.abs(outlineWidth(outline!) - rect.width) <= OUTLINE_BOUNDS_TOLERANCE_PX,
        `the ratio must leave the drag's width alone, and the committed width is ${outlineWidth(outline!).toFixed(1)} against a drag of ${rect.width}`
      )
      .toBe(true);
    expect
      .soft(outlineAspect(outline!), `committed aspect should be ${FIXED_RATIO_VALUE}, not the drag's`)
      .toBeCloseTo(Number(FIXED_RATIO_VALUE), 1);
    expect
      .soft(outlineHeight(outline!), 'the short side should have been grown to the locked ratio')
      .toBeGreaterThan(rect.height);
  });

  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 1024, height: 768 },
  ]) {
    test(`a fixed-size elliptical marquee commits centered Width x Height at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await expect(page.getByTestId('footer-dimensions')).toContainText('Dimensions: 800 × 600 px');
      await page.getByTestId('header-file-menu-button').click();
      await page.getByTestId('header-file-new-button').click();
      await expectNoDiscardPrompt(page);
      const dialog = page.getByTestId('new-image-dialog');
      await expect(dialog).toBeVisible();
      await page.getByTestId('new-image-width-input').fill('1600');
      await page.getByTestId('new-image-height-input').fill('1200');
      await page.getByTestId('new-image-dialog-submit-button').click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByTestId('footer-dimensions')).toContainText('Dimensions: 1600 × 1200 px');
      const devicePixelRatio = await page.evaluate(() => window.devicePixelRatio);
      // resizeCanvas rounds the physical backing-store dimensions at fractional DPRs.
      await expect(getWorkspaceCanvas(page)).toHaveAttribute('width', String(Math.round(1600 * devicePixelRatio)));
      await expect(getWorkspaceCanvas(page)).toHaveAttribute('height', String(Math.round(1200 * devicePixelRatio)));

      await selectEllipticalMarqueeFromSidebar(page);
      const style = marqueeBar(page);
      await style.selectOption('fixed-size');
      const width = page.getByRole('spinbutton', { name: 'Width' });
      const height = page.getByRole('spinbutton', { name: 'Height' });
      await width.fill(FIXED_SIZE_WIDTH);
      await height.fill(FIXED_SIZE_HEIGHT);
      await expect(width).toHaveValue(FIXED_SIZE_WIDTH);
      await expect(height).toHaveValue(FIXED_SIZE_HEIGHT);

      const workspace = page.getByTestId('workspace-container');
      await expect(workspace).toHaveAttribute('data-fit-scale', /^\d+(?:\.\d+)?$/);
      await expect(workspace).toHaveAttribute('data-view-pan-x', '0');
      await expect(workspace).toHaveAttribute('data-view-pan-y', '0');
      await expect(workspace).toHaveAttribute('data-view-effective-zoom', '1');
      await expect(workspace).toHaveAttribute('data-view-rotation', '0');
      const fitScale = Number(await workspace.getAttribute('data-fit-scale'));
      expect(fitScale).toBeGreaterThan(0);

      const box = await measureCanvas(page);
      const rect = marqueeRect(box);
      const press = marqueeTopLeft(box, rect);

      expect(Math.abs(Number(FIXED_SIZE_WIDTH) * (1 - fitScale))).toBeGreaterThan(OUTLINE_BOUNDS_TOLERANCE_PX);
      expect(Math.abs(Number(FIXED_SIZE_HEIGHT) * (1 - fitScale))).toBeGreaterThan(OUTLINE_BOUNDS_TOLERANCE_PX);

      await dragOnCanvas(page, press, marqueeBottomRight(box, rect), { steps: 12 });
      await waitForCommittedAnts(page, 'the committed border after the fixed-size drag');
      const outline = await committedOutline(page);
      expect.soft(outline, 'the fixed-size drag should have committed a border').not.toBeNull();

      const absolutePress = inCanvas(box, rect);
      const pressPoint = { x: absolutePress.left, y: absolutePress.top };
      const centre = outlineCenter(outline!);
      const tolerance = OUTLINE_BOUNDS_TOLERANCE_PX;
      const expectedWidth = Number(FIXED_SIZE_WIDTH) * fitScale;
      const expectedHeight = Number(FIXED_SIZE_HEIGHT) * fitScale;

      // Width and Height are document pixels; the visible ants bounds shrink with the fit.
      expect
        .soft(
          Math.abs(outlineWidth(outline!) - expectedWidth) <= tolerance,
          `the fixed document Width should render as ${expectedWidth.toFixed(1)} page pixels`
        )
        .toBe(true);
      expect
        .soft(
          Math.abs(outlineHeight(outline!) - expectedHeight) <= tolerance,
          `the fixed document Height should render as ${expectedHeight.toFixed(1)} page pixels`
        )
        .toBe(true);

      // The drag must not be what got committed, and the press point must be the CENTRE of
      // what did — a committed rect with a corner on the press point is the drag.
      expect
        .soft(outlineWidth(outline!), 'the committed ellipse should be much smaller than the drag')
        .toBeLessThan(rect.width * 0.7);
      expect.soft(Math.abs(centre.x - pressPoint.x) <= tolerance, 'committed centre x').toBe(true);
      expect.soft(Math.abs(centre.y - pressPoint.y) <= tolerance, 'committed centre y').toBe(true);
      // The fixed document-pixel bounds above prove both dimensions and their ratio; a
      // second ratio computed from rounded screenshot bounds adds only pixel quantization.
    });
  }

  test('holding Shift constrains an elliptical marquee drag to a circle', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);

    await dragOnCanvas(page, marqueeTopLeft(box, rect), marqueeBottomRight(box, rect), {
      steps: 12,
      modifiers: ['Shift'],
    });
    await waitForCommittedAnts(page, 'the committed border after the Shift drag');
    const outline = await committedOutline(page);
    expect.soft(outline, 'the Shift drag should have committed a border').not.toBeNull();

    const dragAspect = rect.width / rect.height;
    expect.soft(dragAspect, 'the drag is deliberately not square').not.toBeCloseTo(1, 1);
    // The circle constraint grows the SHORT side and leaves the long one alone, so the width
    // is the only part of the committed geometry that still matches the drag.
    expect
      .soft(
        Math.abs(outlineWidth(outline!) - rect.width) <= OUTLINE_BOUNDS_TOLERANCE_PX,
        'Shift constraint should leave the width unchanged, matching the drag'
      )
      .toBe(true);
    expect
      .soft(outlineAspect(outline!), 'Shift should have squared the committed ellipse off a 2:1 drag')
      .toBeCloseTo(1, 1);
    expect
      .soft(outlineHeight(outline!), 'Shift should have grown the committed height, squaring the ellipse')
      .toBeGreaterThan(rect.height);
  });

  test('holding Alt draws an elliptical marquee from its press point outwards', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    const press = marqueeTopLeft(box, rect);

    await dragOnCanvas(page, press, marqueeBottomRight(box, rect), { steps: 12, modifiers: ['Alt'] });
    await waitForCommittedAnts(page, 'the committed border after the Alt drag');
    const outline = await committedOutline(page);
    expect.soft(outline, 'the Alt drag should have committed a border').not.toBeNull();

    // Same size as the drag — Alt changes where the ellipse grows from, not how big it is —
    // but centred on the press point rather than laid out from it towards the pointer.
    const centre = outlineCenter(outline!);
    const absolutePress = inCanvas(box, rect);
    expect
      .soft(
        Math.abs(outlineWidth(outline!) - rect.width) <= OUTLINE_BOUNDS_TOLERANCE_PX,
        'Alt constraint should preserve the drag width'
      )
      .toBe(true);
    expect
      .soft(
        Math.abs(outlineHeight(outline!) - rect.height) <= OUTLINE_BOUNDS_TOLERANCE_PX,
        'Alt constraint should preserve the drag height'
      )
      .toBe(true);
    expect.soft(Math.abs(centre.x - absolutePress.left) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'centre x').toBe(true);
    expect.soft(Math.abs(centre.y - absolutePress.top) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'centre y').toBe(true);
  });

  test('an elliptical marquee click without movement commits nothing', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    const press = {
      x: box.x + rect.left + rect.width / 2,
      y: box.y + rect.top + rect.height / 2,
    };
    // The baseline, asserted before the gesture: the blank document's history is a single
    // entry, so undo is disabled until something is committed, and a selection DRAFT on its
    // own cannot enable it. Asserting the baseline explicitly means a failure after the
    // gesture names the gesture rather than a precondition that was never checked.
    await expect(page.getByTestId('undo-button')).toBeDisabled();

    await page.mouse.click(press.x, press.y);

    expect
      .soft(
        await neverHappened(page, () => antsPainted(page), NEGATIVE_WINDOW_MS),
        'a click with no movement encloses nothing, so it must not commit a selection'
      )
      .toBe(true);
    // Nothing entered the timeline either.
    await expect(page.getByTestId('undo-button')).toBeDisabled();
  });

  test('an elliptical marquee drag that returns to its start point commits nothing', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    const press = { x: box.x + rect.left + rect.width / 2, y: box.y + rect.top + rect.height / 2 };
    const away = { x: press.x + 80, y: press.y + 60 };
    // See the sibling test: the baseline is asserted, not assumed.
    await expect(page.getByTestId('undo-button')).toBeDisabled();

    await page.mouse.move(press.x, press.y);
    await page.mouse.down();
    await page.mouse.move(away.x, away.y, { steps: 8 });
    await page.mouse.move(press.x, press.y, { steps: 8 });
    await page.mouse.up();

    expect
      .soft(
        await neverHappened(page, () => antsPainted(page), NEGATIVE_WINDOW_MS),
        'a drag back to its start point encloses nothing, so it must not commit a selection'
      )
      .toBe(true);
    await expect(page.getByTestId('undo-button')).toBeDisabled();
  });

  test('an elliptical marquee is reachable with the M shortcut', async ({ page }) => {
    // M is the marquee TILE, not the elliptical member of it: the tile's primary tool is the
    // rectangular marquee, and Shift+M cycles within the group. Reaching the elliptical tool
    // therefore needs both keys; the distinct contextual hint proves the cycle advanced.
    await page.keyboard.press('m');
    await expect(
      page.getByText('Drag to draw a rectangle. Hold Shift for a square, Alt to draw from the centre.')
    ).toBeVisible();
    await expect(marqueeBar(page)).toBeVisible();
    await page.keyboard.press('Shift+m');
    await expect(
      page.getByText('Drag to draw an ellipse. Hold Shift for a circle, Alt to draw from the centre.')
    ).toBeVisible();
    await expect(marqueeBar(page)).toBeVisible();
  });

  test('an elliptical marquee is reachable from the sidebar flyout by keyboard', async ({ page }) => {
    await openToolFlyoutViaKeyboard(page, 'rectangular-selection');
    await navigateAndSelectInFlyout(page, 'elliptical-selection', 'Elliptical Marquee Tool');
    await expect(marqueeBar(page)).toBeVisible();
  });
});

test.describe('Rectangular Marquee Tool', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('one undo removes the rectangular marquee history entry', async ({ page }) => {
    await clickToolButton(page, 'rectangular-selection');
    await expect(page.getByTestId('undo-button')).toBeDisabled();
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);

    await dragOnCanvas(page, marqueeTopLeft(box, rect), marqueeBottomRight(box, rect), { steps: 20 });
    await waitForCommittedAnts(page, 'the committed rectangular selection border');
    await expect(page.getByTestId('undo-button')).toBeEnabled();

    await page.getByTestId('undo-button').click();
    expect
      .soft(
        await neverHappened(page, () => antsPainted(page), NEGATIVE_WINDOW_MS),
        'one undo must remove the whole selection'
      )
      .toBe(true);
    await expect(page.getByTestId('undo-button')).toBeDisabled();
  });

  test('rectangular marquee is reachable from the sidebar flyout by keyboard', async ({ page }) => {
    await selectEllipticalMarqueeFromSidebar(page);
    await openToolFlyoutViaKeyboard(page, 'elliptical-selection');
    await navigateAndSelectInFlyout(page, 'rectangular-selection', 'Rectangular Marquee Tool');
    await expectToolSelected(page, 'rectangular-selection');
    await expect(
      page.getByText('Drag to draw a rectangle. Hold Shift for a square, Alt to draw from the centre.')
    ).toBeVisible();
  });

  test('a rectangular marquee drag commits a rectangle matching the drag bounds', async ({ page }) => {
    await clickToolButton(page, 'rectangular-selection');
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    const absolute = inCanvas(box, rect);

    await dragOnCanvas(page, marqueeTopLeft(box, rect), marqueeBottomRight(box, rect), { steps: 12 });
    await waitForCommittedAnts(page, 'the committed rectangular border');
    const outline = await committedOutline(page);
    expect.soft(outline, 'the drag should have committed a border').not.toBeNull();
    await expectRectangularContour(page, outline!);

    expect.soft(Math.abs(outline!.left - absolute.left) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'outline left').toBe(true);
    expect.soft(Math.abs(outline!.top - absolute.top) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'outline top').toBe(true);
    expect
      .soft(Math.abs(outline!.right - (absolute.left + rect.width)) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'outline right')
      .toBe(true);
    expect
      .soft(Math.abs(outline!.bottom - (absolute.top + rect.height)) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'outline bottom')
      .toBe(true);
  });

  test('native capture loss cancels a rectangular marquee before release', async ({ page }) => {
    await clickToolButton(page, 'rectangular-selection');
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    const start = marqueeTopLeft(box, rect);
    const end = marqueeBottomRight(box, rect);
    const undo = page.getByTestId('undo-button');
    await expect(undo).toBeDisabled();

    await page.evaluate(() => {
      document.addEventListener(
        'gotpointercapture',
        (capture) => {
          if (!(capture.target instanceof HTMLElement)) throw new Error('Expected the marquee to capture the pointer');
          const target = capture.target;
          target.dataset.marqueeCaptureId = String(capture.pointerId);
          target.addEventListener(
            'lostpointercapture',
            (loss) => {
              if (loss.isTrusted && loss.pointerId === capture.pointerId && loss.buttons === 1) {
                document.documentElement.dataset.marqueeCaptureLost = 'true';
              }
            },
            { once: true }
          );
        },
        { once: true, capture: true }
      );
    });

    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 1, start.y + 1);
    await page.locator('[data-marquee-capture-id]').evaluate((target) => {
      const pointerId = Number(target.getAttribute('data-marquee-capture-id'));
      if (!target.hasPointerCapture(pointerId)) throw new Error('The marquee lost its pointer before the test release');
      target.releasePointerCapture(pointerId);
    });
    await page.mouse.move(end.x, end.y, { steps: 8 });
    await expect(page.locator('html')).toHaveAttribute('data-marquee-capture-lost', 'true');
    await page.mouse.up();
    await expect(undo).toBeDisabled();
    expect(await hasNoCommittedAnts(page)).toBe(true);

    await dragOnCanvas(page, start, end, { steps: 8 });
    await waitForCommittedAnts(page, 'the selection after a fresh drag');
    await expect(undo).toBeEnabled();
  });

  test('the Style select swaps fields for rectangular marquee', async ({ page }) => {
    await clickToolButton(page, 'rectangular-selection');
    const style = marqueeBar(page);
    const ratio = page.getByRole('spinbutton', { name: 'Ratio' });
    const width = page.getByRole('spinbutton', { name: 'Width' });
    const height = page.getByRole('spinbutton', { name: 'Height' });

    await expect(style).toBeVisible();
    await expect(ratio).toBeHidden();
    await expect(width).toBeHidden();
    await expect(height).toBeHidden();

    await style.selectOption('fixed-ratio');
    await expect(ratio).toBeVisible();
    await expect(width).toBeHidden();
    await expect(height).toBeHidden();

    await style.selectOption('fixed-size');
    await expect(width).toBeVisible();
    await expect(height).toBeVisible();
    await expect(ratio).toBeHidden();
  });

  test('a fixed-ratio rectangular marquee locks the committed aspect', async ({ page }) => {
    await clickToolButton(page, 'rectangular-selection');
    const style = marqueeBar(page);
    await style.selectOption('fixed-ratio');
    const ratio = page.getByRole('spinbutton', { name: 'Ratio' });
    await expect(ratio).toBeVisible();
    await ratio.fill(FIXED_RATIO_VALUE);
    await expect(ratio).toHaveValue(FIXED_RATIO_VALUE);

    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    const dragAspect = rect.width / rect.height;
    expect(dragAspect, 'the drag must be wider than the locked ratio').toBeGreaterThan(Number(FIXED_RATIO_VALUE));

    await dragOnCanvas(page, marqueeTopLeft(box, rect), marqueeBottomRight(box, rect), { steps: 12 });
    await waitForCommittedAnts(page, 'the committed border after the locked drag');
    const outline = await committedOutline(page);
    expect.soft(outline, 'the locked drag should have committed a border').not.toBeNull();
    await expectRectangularContour(page, outline!);

    expect
      .soft(outlineAspect(outline!), `committed aspect should be ${FIXED_RATIO_VALUE}`)
      .toBeCloseTo(Number(FIXED_RATIO_VALUE), 1);
    expect
      .soft(Math.abs(outlineHeight(outline!) - rect.height) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'locked height')
      .toBe(true);
    expect
      .soft(
        Math.abs(outlineWidth(outline!) - rect.height * Number(FIXED_RATIO_VALUE)) <= OUTLINE_BOUNDS_TOLERANCE_PX,
        'the locked ratio should shorten the long side'
      )
      .toBe(true);
  });

  test('a fixed-size rectangular marquee keeps configured dimensions when drag ratio differs', async ({ page }) => {
    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 1024, height: 768 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await expect(page.getByTestId('footer-dimensions')).toContainText('Dimensions: 800 × 600 px');
      await page.getByTestId('header-file-menu-button').click();
      await page.getByTestId('header-file-new-button').click();
      await expectNoDiscardPrompt(page);
      const dialog = page.getByTestId('new-image-dialog');
      await expect(dialog).toBeVisible();
      await page.getByTestId('new-image-width-input').fill('1600');
      await page.getByTestId('new-image-height-input').fill('1200');
      await page.getByTestId('new-image-dialog-submit-button').click();
      await expect(dialog).toHaveCount(0);
      await expect(page.getByTestId('footer-dimensions')).toContainText('Dimensions: 1600 × 1200 px');
      const devicePixelRatio = await page.evaluate(() => window.devicePixelRatio);
      await expect(getWorkspaceCanvas(page)).toHaveAttribute('width', String(Math.round(1600 * devicePixelRatio)));
      await expect(getWorkspaceCanvas(page)).toHaveAttribute('height', String(Math.round(1200 * devicePixelRatio)));

      await clickToolButton(page, 'rectangular-selection');
      const style = marqueeBar(page);
      await style.selectOption('fixed-size');
      const fixedWidth = '400';
      const fixedHeight = '200';
      const width = page.getByRole('spinbutton', { name: 'Width' });
      const height = page.getByRole('spinbutton', { name: 'Height' });
      await width.fill(fixedWidth);
      await height.fill(fixedHeight);
      await expect(width).toHaveValue(fixedWidth);
      await expect(height).toHaveValue(fixedHeight);

      const workspace = page.getByTestId('workspace-container');
      await expect(workspace).toHaveAttribute('data-fit-document-width', '1600');
      await expect(workspace).toHaveAttribute('data-fit-document-height', '1200');
      await expect(workspace).toHaveAttribute('data-fit-scale', /^\d+(?:\.\d+)?$/);
      await expect(workspace).toHaveAttribute('data-view-pan-x', '0');
      await expect(workspace).toHaveAttribute('data-view-pan-y', '0');
      await expect(workspace).toHaveAttribute('data-view-effective-zoom', '1');
      await expect(workspace).toHaveAttribute('data-view-rotation', '0');
      const containerSize = await workspace.evaluate((element) => ({
        width: element.clientWidth,
        height: element.clientHeight,
      }));
      const fitOuterWidth = Number(await workspace.getAttribute('data-fit-outer-width'));
      const fitOuterHeight = Number(await workspace.getAttribute('data-fit-outer-height'));
      expect(Math.abs(fitOuterWidth - containerSize.width)).toBeLessThan(1.1);
      expect(Math.abs(fitOuterHeight - containerSize.height)).toBeLessThan(1.1);
      const fitScale = Number(await workspace.getAttribute('data-fit-scale'));
      expect(fitScale).toBeGreaterThan(0);

      const box = await measureCanvas(page);
      const press = { x: box.x + box.width * 0.4, y: box.y + box.height * 0.4 };
      const drag = { x: press.x + 24, y: press.y + 9 };
      expect(Math.abs(Number(fixedWidth) * (1 - fitScale))).toBeGreaterThan(OUTLINE_BOUNDS_TOLERANCE_PX);
      expect(Math.abs(Number(fixedHeight) * (1 - fitScale))).toBeGreaterThan(OUTLINE_BOUNDS_TOLERANCE_PX);

      await dragOnCanvas(page, press, drag, { steps: 12 });
      await waitForCommittedAnts(page, 'the committed border after the fixed-size drag');
      const outline = await committedOutline(page);
      expect.soft(outline, 'the fixed-size drag should have committed a border').not.toBeNull();
      await expectRectangularContour(page, outline!);

      const tolerance = OUTLINE_BOUNDS_TOLERANCE_PX;
      const expectedWidth = Number(fixedWidth) * fitScale;
      const expectedHeight = Number(fixedHeight) * fitScale;

      expect(
        expectedHeight,
        'the fit-shrunk height must leave separated rectangular-contour probe windows'
      ).toBeGreaterThan(24);
      expect.soft(Math.abs(outlineWidth(outline!) - expectedWidth) <= tolerance, 'fixed document width').toBe(true);
      expect.soft(Math.abs(outlineHeight(outline!) - expectedHeight) <= tolerance, 'fixed document height').toBe(true);
      expect.soft(outlineWidth(outline!), 'fixed width must exceed the drag displacement').toBeGreaterThan(48);
      expect.soft(outlineHeight(outline!), 'fixed height must exceed the drag displacement').toBeGreaterThan(24);
    }
  });

  test('typed marquee numbers are used by a canvas click without leaving the field', async ({ page }) => {
    await clickToolButton(page, 'rectangular-selection');
    const style = marqueeBar(page);

    // Real keystrokes: the browser reports an empty value for the half-typed "0.", which must not be overwritten.
    await style.selectOption('fixed-ratio');
    const ratio = page.getByRole('spinbutton', { name: 'Ratio' });
    await ratio.selectText();
    await ratio.press('Backspace');
    await ratio.pressSequentially('0.5');
    await expect(ratio).toHaveValue('0.5');

    await style.selectOption('fixed-size');
    const width = page.getByRole('spinbutton', { name: 'Width' });
    const height = page.getByRole('spinbutton', { name: 'Height' });
    await width.selectText();
    await width.pressSequentially('320');
    await height.selectText();
    await height.press('Backspace');
    await expect(height).toHaveValue('');
    await height.pressSequentially('160');
    await expect(height).toBeFocused();

    const fitScale = Number(await page.getByTestId('workspace-container').getAttribute('data-fit-scale'));
    const box = await measureCanvas(page);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await waitForCommittedAnts(page, 'the committed border after the fixed-size click');
    const outline = await committedOutline(page);
    expect(outline, 'the click should have committed a border').not.toBeNull();
    expect(Math.abs(outlineWidth(outline!) - 320 * fitScale)).toBeLessThanOrEqual(OUTLINE_BOUNDS_TOLERANCE_PX);
    expect(Math.abs(outlineHeight(outline!) - 160 * fitScale)).toBeLessThanOrEqual(OUTLINE_BOUNDS_TOLERANCE_PX);
  });

  test('holding Shift constrains a rectangular marquee drag to a square', async ({ page }) => {
    await clickToolButton(page, 'rectangular-selection');
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    expect(Math.abs(rect.width - rect.height)).toBeGreaterThan(OUTLINE_BOUNDS_TOLERANCE_PX * 2);

    await dragOnCanvas(page, marqueeTopLeft(box, rect), marqueeBottomRight(box, rect), {
      steps: 12,
      modifiers: ['Shift'],
    });
    await waitForCommittedAnts(page, 'the committed border after the Shift drag');
    const outline = await committedOutline(page);
    expect.soft(outline, 'the Shift drag should have committed a border').not.toBeNull();
    await expectRectangularContour(page, outline!);

    expect.soft(outlineAspect(outline!), 'Shift should have squared the committed rectangle').toBeCloseTo(1, 1);
    expect
      .soft(Math.abs(outlineWidth(outline!) - rect.width) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'square width')
      .toBe(true);
    expect.soft(outlineHeight(outline!), 'Shift should have grown the short side').toBeGreaterThan(rect.height);
  });

  test('holding Alt draws a rectangular marquee from its press point outwards', async ({ page }) => {
    await clickToolButton(page, 'rectangular-selection');
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    const press = marqueeTopLeft(box, rect);

    await dragOnCanvas(page, press, marqueeBottomRight(box, rect), { steps: 12, modifiers: ['Alt'] });
    await waitForCommittedAnts(page, 'the committed border after the Alt drag');
    const outline = await committedOutline(page);
    expect.soft(outline, 'the Alt drag should have committed a border').not.toBeNull();
    await expectRectangularContour(page, outline!);

    const centre = outlineCenter(outline!);
    expect
      .soft(Math.abs(outlineWidth(outline!) - rect.width * 2) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'Alt width')
      .toBe(true);
    expect
      .soft(Math.abs(outlineHeight(outline!) - rect.height * 2) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'Alt height')
      .toBe(true);
    expect.soft(Math.abs(centre.x - press.x) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'centre x').toBe(true);
    expect.soft(Math.abs(centre.y - press.y) <= OUTLINE_BOUNDS_TOLERANCE_PX, 'centre y').toBe(true);
  });

  test('a rectangular marquee click without movement commits nothing', async ({ page }) => {
    await clickToolButton(page, 'rectangular-selection');
    const box = await measureCanvas(page);
    const rect = marqueeRect(box);
    const press = { x: box.x + rect.left + rect.width / 2, y: box.y + rect.top + rect.height / 2 };
    await expect(page.getByTestId('undo-button')).toBeDisabled();

    await page.mouse.click(press.x, press.y);

    expect
      .soft(
        await neverHappened(page, () => antsPainted(page), NEGATIVE_WINDOW_MS),
        'a click with no movement must not commit a selection'
      )
      .toBe(true);
    await expect(page.getByTestId('undo-button')).toBeDisabled();
  });
});

test.describe('Quick selection', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('a quick selection stroke commits the region it brushed and not the rest of the document', async ({
    page,
  }, testInfo) => {
    await paintRedBand(page);
    await selectQuickSelectionFromSidebar(page);
    const bandBox = await measureCanvas(page);
    const clip = await visibleCanvasClip(page, bandBox);

    // The stroke is placed on the MEASURED band, not on the rectangle the paint hoped for,
    // so a canvas reflow between the two tools cannot quietly move the brush off the region.
    const bandImage = await loadImageData(await captureCanvasScreenshot(page, clip, testInfo, 'qs-band'));
    const band = await bandBoundsIn(bandImage);
    expect.soft(band.found, 'the painted band should be present in the capture').toBe(true);
    const bandCss = screenshotBoundsToCss(
      { ...band, imageWidth: bandImage.width, imageHeight: bandImage.height },
      clip
    );
    const bandLeft = bandCss.left;
    const bandRight = bandCss.right;
    const bandTop = bandCss.top;
    const bandBottom = bandCss.bottom;
    const bandCentreY = (bandTop + bandBottom) / 2;

    await dragOnCanvas(
      page,
      { x: bandLeft + (bandRight - bandLeft) * 0.35, y: bandCentreY },
      { x: bandLeft + (bandRight - bandLeft) * 0.65, y: bandCentreY },
      { steps: 12 }
    );
    await waitForCommittedAnts(page, 'the committed border around the brushed region');
    const outline = await committedOutline(page);
    expect.soft(outline, 'the brushed region should have committed a border').not.toBeNull();

    // "Covers the near region": the committed boundary traces the band's own edges, and takes
    // in nearly all of its width. Containment with a small margin is the direction that
    // tolerates the two measurements disagreeing about antialiased edge pixels.
    const margin = OUTLINE_BOUNDS_TOLERANCE_PX * 2;
    expect.soft(outline!.left).toBeGreaterThanOrEqual(bandLeft - margin);
    expect.soft(outline!.right).toBeLessThanOrEqual(bandRight + margin);
    expect.soft(outline!.top).toBeGreaterThanOrEqual(bandTop - margin);
    expect.soft(outline!.bottom).toBeLessThanOrEqual(bandBottom + margin);
    expect
      .soft(outlineWidth(outline!), 'the committed region should span the band')
      .toBeGreaterThan((bandRight - bandLeft) * 0.8);
    expect
      .soft(outlineHeight(outline!), 'the committed region should be the band, not the document')
      .toBeLessThan((bandBottom - bandTop) * 3);

    // "Not the far region": the white field around the band is contiguous and a click away,
    // so a grow that leaked out of the band would have taken all of it and the committed
    // region would reach the canvas edges. Bounding it away from the top and the bottom of
    // the canvas is the observable form of that.
    expect.soft(outline!.top).toBeGreaterThan(bandBox.y + bandBox.height * 0.2);
    expect.soft(outline!.bottom).toBeLessThan(bandBox.y + bandBox.height * 0.6);
  });

  test('a quick selection stroke is one commit that a single undo removes', async ({ page }, testInfo) => {
    await paintRedBand(page);
    await selectQuickSelectionFromSidebar(page);
    const bandBox = await measureCanvas(page);
    const clip = await visibleCanvasClip(page, bandBox);
    const bandImage = await loadImageData(await captureCanvasScreenshot(page, clip, testInfo, 'qs-commit-band'));
    const band = await bandBoundsIn(bandImage);
    const bandCss = screenshotBoundsToCss(
      { ...band, imageWidth: bandImage.width, imageHeight: bandImage.height },
      clip
    );
    const centreY = (bandCss.top + bandCss.bottom) / 2;
    const left = bandCss.left;
    const right = bandCss.right;

    // A long stroke: a per-pointer-move commit would leave one history entry per sample, and
    // a single undo would then leave a selection behind.
    await dragOnCanvas(page, { x: left + 20, y: centreY }, { x: right - 20, y: centreY }, { steps: 24 });
    await waitForCommittedAnts(page, 'the committed border around the brushed region');
    await expect(page.getByTestId('undo-button')).toBeEnabled();

    await page.getByTestId('undo-button').click();
    expect
      .soft(
        await neverHappened(page, () => antsPainted(page), NEGATIVE_WINDOW_MS),
        'one undo must remove the whole brushed region'
      )
      .toBe(true);
    // Undo is NOT asserted to be disabled here: this test paints a band first, and that
    // layer creation is its own history entry, so the cursor is still on it after the undo
    // that removed the selection.
  });

  test('a raster-backed quick selection commits, undoes and redoes through the UI', async ({ page }) => {
    await selectQuickSelectionFromSidebar(page);
    const sizeSlider = page.locator('#quick-selection-size');
    await sizeSlider.focus();
    await sizeSlider.press('Home');
    await expect(sizeSlider).toHaveValue('1');

    const pattern = { x: 280, y: 180, size: 200, color: KNOWN_RED };
    const canvas = getWorkspaceCanvas(page);
    await canvas.evaluate((element, region) => {
      if (!(element instanceof HTMLCanvasElement)) throw new Error('the workspace canvas is not a canvas');
      const context = element.getContext('2d');
      if (!context) throw new Error('the workspace canvas has no 2d context');

      // The 200px crosshatch is one 4-connected selection with 40,400 boundary edges, above
      // the 32,768-edge vector budget. Build it in logical document pixels so this still holds
      // if the browser canvas backing store is scaled for a high-DPI device.
      context.save();
      context.setTransform(element.width / 800, 0, 0, element.height / 600, 0, 0);
      context.fillStyle = '#ffffff';
      context.fillRect(region.x, region.y, region.size, region.size);
      context.fillStyle = region.color;
      for (let x = 0; x < region.size; x += 2) {
        context.fillRect(region.x + x, region.y, 1, region.size);
      }
      for (let y = 0; y < region.size; y += 2) {
        context.fillRect(region.x, region.y + y, region.size, 1);
      }
      context.restore();
    }, pattern);

    const toPagePoint = async (x: number, y: number): Promise<PagePoint> =>
      canvas.evaluate(
        (element, point) => {
          if (!(element instanceof HTMLCanvasElement)) throw new Error('the workspace canvas is not a canvas');
          const rect = element.getBoundingClientRect();
          const scale = Math.min(rect.width / 800, rect.height / 600);
          const offsetX = (rect.width - 800 * scale) / 2;
          const offsetY = (rect.height - 600 * scale) / 2;
          return { x: rect.left + offsetX + point.x * scale, y: rect.top + offsetY + point.y * scale };
        },
        { x, y }
      );

    const start = await toPagePoint(pattern.x + 4.5, pattern.y + 1.5);
    const end = await toPagePoint(pattern.x + 4.5, pattern.y + 5.5);
    await expect(page.getByTestId('undo-button')).toBeDisabled();
    await dragOnCanvas(page, start, end, { steps: 4 });
    await waitForCommittedAnts(page, 'the committed raster-backed Quick Selection');

    // Rows on a horizontal stroke expose the separated vertical boundaries; rows between those
    // strokes are solid boundary runs across the whole crosshatch and cannot measure the gaps.
    const interiorGridRows = [26, 28, 30, 32].map((offset) => ({
      x: pattern.x,
      y: pattern.y + offset,
      width: pattern.size,
      height: 1,
    }));
    const expectManyInteriorBoundaries = async () => {
      await expect
        .poll(
          async () => {
            const runCounts = await Promise.all(
              interiorGridRows.map(async (row) => (await readAntRuns(page, row, 'row'))[0]?.length ?? 0)
            );
            return runCounts.filter((count) => count > 20).length;
          },
          { message: 'multiple interior rows should retain many crosshatch boundaries' }
        )
        .toBeGreaterThan(1);
    };
    await expectManyInteriorBoundaries();
    await expect(page.getByTestId('undo-button')).toBeEnabled();

    await page.getByTestId('undo-button').click();
    await expect.poll(() => hasNoCommittedAnts(page)).toBe(true);
    await expect(page.getByTestId('redo-button')).toBeEnabled();

    await page.getByTestId('redo-button').click();
    await waitForCommittedAnts(page, 'the redone raster-backed Quick Selection');
    await expectManyInteriorBoundaries();
  });

  test('a quick selection is reachable with the W shortcut', async ({ page }) => {
    // W is the object-selection TILE; its primary is the Magic Wand, and Shift+W cycles to
    // the quick selection. Asserting both bars is what proves the cycle advanced.
    await page.keyboard.press('w');
    await expect(page.getByText('Click a color area to select connected similar pixels.')).toBeVisible();
    await expect(quickSelectionBar(page)).toHaveCount(0);
    await page.keyboard.press('Shift+w');
    await expect(quickSelectionBar(page)).toBeVisible();
  });

  test('a quick selection is reachable from the sidebar flyout by keyboard', async ({ page }) => {
    await openToolFlyoutViaKeyboard(page, 'magic-wand');
    await navigateAndSelectInFlyout(page, 'quick-selection', 'Quick Selection Tool');
    await expect(quickSelectionBar(page)).toBeVisible();
  });
});

test.describe('Magic Wand', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('a non-contiguous raster-backed selection commits, undoes and redoes through the UI', async ({ page }) => {
    await selectMagicWandFromSidebar(page);
    const contiguous = page.getByRole('checkbox', { name: 'Contiguous' });
    await expect(contiguous).toBeChecked();

    const tolerance = page.locator('#magic-wand-tolerance');
    await tolerance.focus();
    await tolerance.press('Home');
    await expect(tolerance).toHaveValue('0');

    const pattern = { x: 280, y: 180, size: 200, color: KNOWN_RED };
    const canvas = getWorkspaceCanvas(page);
    const paintPattern = async () => {
      await canvas.evaluate((element, region) => {
        if (!(element instanceof HTMLCanvasElement)) throw new Error('the workspace canvas is not a canvas');
        const context = element.getContext('2d');
        if (!context) throw new Error('the workspace canvas has no 2d context');

        // This grid has 10,000 isolated red pixels and 40,000 boundary edges, above the
        // 32,768-edge vector budget. Non-contiguous mode must select all of them.
        context.save();
        context.setTransform(element.width / 800, 0, 0, element.height / 600, 0, 0);
        context.fillStyle = '#ffffff';
        context.fillRect(region.x, region.y, region.size, region.size);
        context.fillStyle = region.color;
        for (let y = 0; y < region.size; y += 2) {
          for (let x = 0; x < region.size; x += 2) {
            context.fillRect(region.x + x, region.y + y, 1, 1);
          }
        }
        context.restore();
      }, pattern);
    };
    await paintPattern();

    const toPagePoint = async (x: number, y: number) =>
      canvas.evaluate(
        (element, point) => {
          if (!(element instanceof HTMLCanvasElement)) throw new Error('the workspace canvas is not a canvas');
          const rect = element.getBoundingClientRect();
          const scale = Math.min(rect.width / 800, rect.height / 600);
          const offsetX = (rect.width - 800 * scale) / 2;
          const offsetY = (rect.height - 600 * scale) / 2;
          return { x: rect.left + offsetX + point.x * scale, y: rect.top + offsetY + point.y * scale };
        },
        { x, y }
      );

    // Click the center of an isolated red pixel so rounding cannot land on adjacent white.
    const seed = await toPagePoint(pattern.x + 4.5, pattern.y + 4.5);
    const interiorGridRows = [25, 27, 29, 31].map((offset) => ({
      x: pattern.x,
      y: pattern.y + offset,
      width: pattern.size,
      height: 1,
    }));
    const expectManyInteriorBoundaries = async () => {
      await expect
        .poll(async () => {
          const runCounts = await Promise.all(
            interiorGridRows.map(async (row) => (await readAntRuns(page, row, 'row'))[0]?.length ?? 0)
          );
          return runCounts.filter((count) => count > 20).length;
        })
        .toBeGreaterThan(1);
    };

    await expect(page.getByTestId('undo-button')).toBeDisabled();
    await page.mouse.click(seed.x, seed.y);
    await waitForCommittedAnts(page, 'the contiguous Magic Wand selection');
    await expect(page.getByText('1 matching pixels')).toBeVisible();
    await expect
      .poll(async () => {
        const runCounts = await Promise.all(
          interiorGridRows.map(async (row) => (await readAntRuns(page, row, 'row'))[0]?.length ?? 0)
        );
        return runCounts.filter((count) => count > 20).length;
      })
      .toBe(0);

    await page.getByTestId('undo-button').click();
    await expect.poll(() => hasNoCommittedAnts(page)).toBe(true);
    await expect(page.getByTestId('redo-button')).toBeEnabled();
    await contiguous.uncheck();
    await expect(contiguous).not.toBeChecked();
    await paintPattern();
    await page.mouse.click(seed.x, seed.y);
    await waitForCommittedAnts(page, 'the committed raster-backed non-contiguous Magic Wand selection');
    await expect(page.getByText('10,000 matching pixels')).toBeVisible();
    await expectManyInteriorBoundaries();
    await expect(page.getByTestId('undo-button')).toBeEnabled();

    await page.getByTestId('undo-button').click();
    await expect.poll(() => hasNoCommittedAnts(page)).toBe(true);
    await expect(page.getByTestId('redo-button')).toBeEnabled();

    await page.getByTestId('redo-button').click();
    await waitForCommittedAnts(page, 'the redone raster-backed Magic Wand selection');
    await expectManyInteriorBoundaries();
  });
});
