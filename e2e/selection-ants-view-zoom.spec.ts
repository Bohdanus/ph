import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas, loadImageData } from './helpers/canvas-helpers';
import { measureAntsLine } from './helpers/ants-line-measure';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import type { Point } from './helpers/screenshot-scale';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

/**
 * The vector selection ants and the Move tool's layer outline, measured on the screen under view zoom, rotation,
 * pan and DPR (PEWORK-599).
 *
 * The border is drawn into a document-sized canvas that CSS then fits, zooms, rotates and pans, so no reading of
 * that canvas says how long a dash is on screen. These tests read a screenshot instead. The document is pure red,
 * which keeps both ant colours visible and lets each pixel be split exactly into black, white and background.
 */

type Size = { width: number; height: number };

// A photo the fit shrinks, and a small document the fit enlarges, where one backing pixel is wider than 1 CSS px.
const DOCUMENTS: Size[] = [
  { width: 2400, height: 1800 },
  { width: 800, height: 600 },
];

// A marquee wide enough that its top edge holds several dash periods at 25%, and near enough to the document's
// centre that the edge stays on screen at 400%.
const selectionCorners = ({ width, height }: Size): { from: Point; to: Point } => ({
  from: { x: width * 0.125, y: height * 0.4 },
  to: { x: width * 0.875, y: height * 0.63 },
});

/** The design values in CSS px: 6 black + 6 white, 1 wide. */
const DASH_CSS_PX = 6;
const LINE_WIDTH_CSS_PX = 1;
/**
 * The canvas is sized to the document times the DPR, so it draws nothing thinner than one of its pixels and no
 * dash shorter than two; past that, view zoom enlarges the chrome instead of fading it out.
 */
const MIN_LINE_BACKING_PX = 1;
const MIN_DASH_BACKING_PX = 2;
/**
 * Accepted ratios of measured to expected, and the least opacity. Antialiasing differs between rasterizers, so each
 * bound sits between what the correct drawing measures and what the broken ones do, not close around the former
 * (measured on macOS Chrome):
 * - period: correct 0.97-1.01. With no view-zoom divisor on the selection: 0, 0.25-0.5 or 2-4.
 * - width: correct 0.71-1.14 (Chrome draws a stroke under one backing pixel at about 0.73 of its nominal coverage,
 *   at unit zoom as much as zoomed). Without the one-backing-pixel floor, where the border fades: 0.5 or less.
 *   With no view-zoom divisor on the selection: 0.27 or less zoomed out.
 * - peak opacity: correct 0.25 or more; a border the missing floor thinned out of sight, 0.08 or less.
 */
const PERIOD_RANGE = { min: 0.85, max: 1.15 };
const WIDTH_RANGE = { min: 0.6, max: 1.5 };
const MIN_PEAK_OPACITY = 0.15;

type View = { zoom: number; rotation: number; pan: Point };

const UNMOVED: View = { zoom: 1, rotation: 0, pan: { x: 0, y: 0 } };

const VIEWS = [
  { name: 'upright', rotation: 0, pan: { x: 0, y: 0 } },
  { name: 'rotated 30 degrees and panned', rotation: 30, pan: { x: 50, y: -35 } },
];

/** Sampled edge: kept this far from the selection corners and from the workspace border. */
const CORNER_INSET_CSS_PX = 12;
const WORKSPACE_INSET_CSS_PX = 20;

async function openRedDocument(page: Page, size: Size): Promise<void> {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-new-button').click();
  await expectNoDiscardPrompt(page);
  await page.getByTestId('new-image-width-input').fill(String(size.width));
  await page.getByTestId('new-image-height-input').fill(String(size.height));
  await page.getByTestId('new-image-background-color-input').fill('#ff0000');
  await page.getByTestId('new-image-dialog-submit-button').click();
  await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
  await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-fit-document-width', String(size.width));
}

/** A drag between two document points, made while the view is still the contain fit. */
async function dragOnDocument(page: Page, size: Size, from: Point, to: Point): Promise<void> {
  const box = await workspaceBox(page);
  const start = toPage(box, size, UNMOVED, from);
  const end = toPage(box, size, UNMOVED, to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
}

type Marked = {
  name: string;
  /** Document px by which the border's box reaches past `selectionCorners` on every side. */
  outset: number;
  /** Puts a black-and-white dashed border around that box, or what shows it later. */
  mark: (page: Page, size: Size) => Promise<void>;
  show: (page: Page, size: Size, view: View) => Promise<void>;
};

const BORDERS: Marked[] = [
  {
    name: 'selection',
    outset: 0,
    mark: async (page, size) => {
      await clickToolButton(page, 'rectangular-selection');
      const { from, to } = selectionCorners(size);
      await dragOnDocument(page, size, from, to);
    },
    show: async () => {},
  },
  {
    name: 'Move tool layer outline',
    // A shape layer's box holds its stroke, which reaches past the drag.
    outset: 4,
    mark: async (page, size) => {
      await openToolFlyout(page, 'shape');
      await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });
      // Red on red: the layers add nothing to the screenshot but the outline drawn around one of them.
      await page.getByTestId('foreground-color-input').fill('#ff0000');
      const rows = page.getByTestId('layer-row');
      const before = await rows.count();
      const { from, to } = selectionCorners(size);
      await dragOnDocument(page, size, from, to);
      await expect(rows).toHaveCount(before + 1);
      // A second layer takes the active layer's handles away from the measured one.
      await dragOnDocument(
        page,
        size,
        { x: size.width * 0.9, y: size.height * 0.9 },
        { x: size.width * 0.95, y: size.height * 0.95 }
      );
      await expect(rows).toHaveCount(before + 2);
    },
    // Hovering a layer with the Move tool outlines it.
    show: async (page, size, view) => {
      await page.keyboard.press('v');
      const { from, to } = selectionCorners(size);
      const inside = toPage(await workspaceBox(page), size, view, { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 });
      await page.mouse.move(inside.x + 3, inside.y + 3);
      await page.mouse.move(inside.x, inside.y);
    },
  },
];

type Box = { x: number; y: number; width: number; height: number };

async function workspaceBox(page: Page): Promise<Box> {
  const box = await page.getByTestId('workspace-container').boundingBox();
  if (!box) throw new Error('the workspace has no box');
  return box;
}

function fitScale(box: Box, size: Size): number {
  return Math.min(box.width / size.width, box.height / size.height);
}

async function effectiveZoom(page: Page): Promise<number> {
  return Number(await page.getByTestId('workspace-container').getAttribute('data-view-effective-zoom'));
}

/** Sets the view transform the way a user does: Zoom tool wheel, Rotate View angle, Hand tool wheel. */
async function setView(page: Page, view: View): Promise<void> {
  const { zoom, rotation, pan } = view;
  await page.keyboard.press('z');
  // Above 500% physical magnification the pixel grid would be drawn across the measured line.
  await page.getByTestId('pixel-grid-toggle').uncheck();
  await page.getByTestId('pixel-grid-toggle').blur();
  await page.keyboard.press('r');
  await page.getByTestId('rotate-view-angle').fill(String(rotation));
  await page.getByTestId('rotate-view-angle').blur();

  await page.keyboard.press('z');
  const box = await workspaceBox(page);
  const centre = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 };
  // The wheel handler multiplies magnification by 2^(-deltaY / 240), about the pointer. The event is dispatched
  // rather than sent through `page.mouse.wheel`, whose deltas arrive divided by the device scale factor.
  const deltaY = -240 * Math.log2(zoom / (await effectiveZoom(page)));
  await page.getByLabel('zoom view surface').dispatchEvent('wheel', { ...centre, deltaY, ctrlKey: true });
  await expect.poll(() => effectiveZoom(page)).toBeCloseTo(zoom, 3);

  await page.keyboard.press('h');
  await expect(page.getByTestId('hand-zoom-level')).toBeVisible();
  // Zooming about the centre leaves the pan at zero; a plain wheel then pans by minus its delta.
  const current = await page.locator('.zoom-container').evaluate((node) => {
    const match = /translate\((-?[\d.e-]+)px, (-?[\d.e-]+)px\)/.exec((node as HTMLElement).style.transform);
    return { x: Number(match?.[1] ?? 0), y: Number(match?.[2] ?? 0) };
  });
  await page
    .getByLabel('hand view surface')
    .dispatchEvent('wheel', { deltaX: current.x - pan.x, deltaY: current.y - pan.y });
  await expect
    .poll(() => page.locator('.zoom-container').evaluate((node) => (node as HTMLElement).style.transform))
    .toBe(
      pan.x === 0 && pan.y === 0 && zoom === 1 && rotation === 0
        ? ''
        : `translate(${pan.x}px, ${pan.y}px) scale(${await page
            .getByTestId('workspace-container')
            .getAttribute('data-view-effective-zoom')}) rotate(${rotation}deg)`
    );
}

/** Where a document point lands on the page: the contain fit, then the view's zoom, rotation and pan. */
function toPage(box: Box, size: Size, view: View, point: Point): Point {
  const fit = fitScale(box, size);
  const radians = (view.rotation * Math.PI) / 180;
  const x = (point.x - size.width / 2) * fit;
  const y = (point.y - size.height / 2) * fit;
  return {
    x: box.x + box.width / 2 + view.pan.x + view.zoom * (x * Math.cos(radians) - y * Math.sin(radians)),
    y: box.y + box.height / 2 + view.pan.y + view.zoom * (x * Math.sin(radians) + y * Math.cos(radians)),
  };
}

/** The border's top edge in page CSS px, trimmed to the part that is inside the workspace. */
function visibleTopEdge(box: Box, size: Size, view: View, outset: number): { from: Point; to: Point } {
  const { from, to } = selectionCorners(size);
  const a = toPage(box, size, view, { x: from.x - outset, y: from.y - outset });
  const b = toPage(box, size, view, { x: to.x + outset, y: from.y - outset });
  const length = Math.hypot(b.x - a.x, b.y - a.y);

  let low = CORNER_INSET_CSS_PX / length;
  let high = 1 - low;
  for (const axis of ['x', 'y'] as const) {
    const extent = axis === 'x' ? box.width : box.height;
    const delta = b[axis] - a[axis];
    const min = box[axis] + WORKSPACE_INSET_CSS_PX;
    const max = box[axis] + extent - WORKSPACE_INSET_CSS_PX;
    if (Math.abs(delta) < 1e-9) {
      if (a[axis] < min || a[axis] > max) high = low;
      continue;
    }
    const first = (min - a[axis]) / delta;
    const second = (max - a[axis]) / delta;
    low = Math.max(low, Math.min(first, second));
    high = Math.min(high, Math.max(first, second));
  }
  const at = (t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  return { from: at(low), to: at(Math.max(low, high)) };
}

async function measureTopEdge(page: Page, size: Size, view: View, outset: number) {
  const box = await workspaceBox(page);
  const clip = {
    x: Math.ceil(box.x),
    y: Math.ceil(box.y),
    width: Math.floor(box.width) - 1,
    height: Math.floor(box.height) - 1,
  };
  const shot = await page.screenshot({ clip, scale: 'device' });
  const image = await loadImageData(shot);
  const edge = visibleTopEdge(box, size, view, outset);
  return measureAntsLine(image, clip, edge.from, edge.to);
}

for (const deviceScaleFactor of [1, 2]) {
  test.describe(`ants on screen at DPR ${deviceScaleFactor}`, () => {
    test.use({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor });

    for (const border of BORDERS) {
      for (const size of DOCUMENTS) {
        for (const zoom of [0.25, 1, 4]) {
          const title =
            `keeps the ${border.name} screen-sized and visible at ${zoom * 100}% ` +
            `on a ${size.width}px wide document`;
          test(title, async ({ page }, testInfo) => {
            test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
            await openRedDocument(page, size);
            await border.mark(page, size);

            for (const turned of VIEWS) {
              const view: View = { zoom, ...turned };
              await setView(page, view);
              await border.show(page, size, view);
              // The ants loop draws on the next frame after a view change.
              await page.evaluate(
                () =>
                  new Promise<void>((done) => {
                    requestAnimationFrame(() => requestAnimationFrame(() => done()));
                  })
              );

              const line = await measureTopEdge(page, size, view, border.outset);
              const fit = fitScale(await workspaceBox(page), size);
              // CSS px on screen: the design size, unless view zoom has made the canvas's own pixels larger.
              const onScreen = (cssPx: number, minBackingPx: number) =>
                Math.max(cssPx, Math.min(cssPx * zoom, (minBackingPx * fit * zoom) / deviceScaleFactor));
              const period = 2 * onScreen(DASH_CSS_PX, MIN_DASH_BACKING_PX);
              const width = onScreen(LINE_WIDTH_CSS_PX, MIN_LINE_BACKING_PX);
              const report =
                `${border.name}, DPR ${deviceScaleFactor}, ${size.width}x${size.height}, fit ${fit.toFixed(3)}, ` +
                `${zoom * 100}%, ${turned.name}: period ${line.periodCssPx} (expected ${period.toFixed(2)}), ` +
                `width ${line.widthCssPx} (expected ${width.toFixed(2)}), peak ${line.peakOpacity}`;
              testInfo.annotations.push({ type: 'measurement', description: report });

              expect(line.sampledLengthCssPx, report).toBeGreaterThan(3 * period);
              expect.soft(line.periodCssPx / period, report).toBeGreaterThanOrEqual(PERIOD_RANGE.min);
              expect.soft(line.periodCssPx / period, report).toBeLessThanOrEqual(PERIOD_RANGE.max);
              expect.soft(line.widthCssPx / width, report).toBeGreaterThanOrEqual(WIDTH_RANGE.min);
              expect.soft(line.widthCssPx / width, report).toBeLessThanOrEqual(WIDTH_RANGE.max);
              expect.soft(line.peakOpacity, report).toBeGreaterThanOrEqual(MIN_PEAK_OPACITY);
            }
          });
        }
      }
    }
  });
}
