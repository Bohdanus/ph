import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas, loadImageData } from './helpers/canvas-helpers';
import { measureAntsLine } from './helpers/ants-line-measure';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import type { Point } from './helpers/screenshot-scale';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * The vector selection ants, measured on the screen under view zoom, rotation, pan and DPR (PEWORK-599).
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
const PERIOD_TOLERANCE = { cssPx: 0.6, ratio: 0.05 };
// Chrome draws a stroke under one backing pixel at about 0.73 of its nominal coverage (the 800px document at DPR 1,
// at unit zoom as much as zoomed), hence the wide relative tolerance.
const WIDTH_TOLERANCE = { cssPx: 0.3, ratio: 0.3 };
/** A border under this is not visible: before the floor it measured 0.08 at 400% on a 1x display. */
const MIN_PEAK_OPACITY = 0.2;

const VIEWS = [
  { name: 'upright', rotation: 0, pan: { x: 0, y: 0 } },
  { name: 'rotated 30 degrees and panned', rotation: 30, pan: { x: 50, y: -35 } },
];

/** Sampled edge: kept this far from the selection corners and from the workspace border. */
const CORNER_INSET_CSS_PX = 12;
const WORKSPACE_INSET_CSS_PX = 20;

async function openRedDocumentWithSelection(page: Page, size: Size): Promise<void> {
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
  await clickToolButton(page, 'rectangular-selection');

  const workspace = page.getByTestId('workspace-container');
  await expect(workspace).toHaveAttribute('data-fit-document-width', String(size.width));
  const box = await workspaceBox(page);
  const fit = fitScale(box, size);
  const client = (point: Point): Point => ({
    x: box.x + (box.width - size.width * fit) / 2 + point.x * fit,
    y: box.y + (box.height - size.height * fit) / 2 + point.y * fit,
  });
  const corners = selectionCorners(size);
  const from = client(corners.from);
  const to = client(corners.to);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
}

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
async function setView(page: Page, zoom: number, rotation: number, pan: Point): Promise<void> {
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

/** The selection's top edge in page CSS px, trimmed to the part that is inside the workspace. */
function visibleTopEdge(box: Box, size: Size, zoom: number, rotation: number, pan: Point): { from: Point; to: Point } {
  const fit = fitScale(box, size);
  const radians = (rotation * Math.PI) / 180;
  const toPage = (point: Point): Point => {
    const x = (point.x - size.width / 2) * fit;
    const y = (point.y - size.height / 2) * fit;
    return {
      x: box.x + box.width / 2 + pan.x + zoom * (x * Math.cos(radians) - y * Math.sin(radians)),
      y: box.y + box.height / 2 + pan.y + zoom * (x * Math.sin(radians) + y * Math.cos(radians)),
    };
  };
  const corners = selectionCorners(size);
  const a = toPage(corners.from);
  const b = toPage({ x: corners.to.x, y: corners.from.y });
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

async function measureTopEdge(page: Page, size: Size, zoom: number, rotation: number, pan: Point) {
  const box = await workspaceBox(page);
  const clip = {
    x: Math.ceil(box.x),
    y: Math.ceil(box.y),
    width: Math.floor(box.width) - 1,
    height: Math.floor(box.height) - 1,
  };
  const shot = await page.screenshot({ clip, scale: 'device' });
  const image = await loadImageData(shot);
  const edge = visibleTopEdge(box, size, zoom, rotation, pan);
  return measureAntsLine(image, clip, edge.from, edge.to);
}

for (const deviceScaleFactor of [1, 2]) {
  test.describe(`selection ants on screen at DPR ${deviceScaleFactor}`, () => {
    test.use({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor });

    for (const size of DOCUMENTS) {
      for (const zoom of [0.25, 1, 4]) {
        const title = `keeps the border screen-sized and visible at ${zoom * 100}% on a ${size.width}px wide document`;
        test(title, async ({ page }, testInfo) => {
          test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
          await openRedDocumentWithSelection(page, size);

          for (const view of VIEWS) {
            await setView(page, zoom, view.rotation, view.pan);
            // The ants loop draws on the next frame after a view change.
            await page.evaluate(
              () =>
                new Promise<void>((done) => {
                  requestAnimationFrame(() => requestAnimationFrame(() => done()));
                })
            );

            const line = await measureTopEdge(page, size, zoom, view.rotation, view.pan);
            const fit = fitScale(await workspaceBox(page), size);
            // CSS px on screen: the design size, unless view zoom has made the canvas's own pixels larger than that.
            const onScreen = (cssPx: number, minBackingPx: number) =>
              Math.max(cssPx, Math.min(cssPx * zoom, (minBackingPx * fit * zoom) / deviceScaleFactor));
            const period = 2 * onScreen(DASH_CSS_PX, MIN_DASH_BACKING_PX);
            const width = onScreen(LINE_WIDTH_CSS_PX, MIN_LINE_BACKING_PX);
            const report =
              `DPR ${deviceScaleFactor}, ${size.width}x${size.height}, fit ${fit.toFixed(3)}, ${zoom * 100}%, ` +
              `${view.name}: period ${line.periodCssPx} (expected ${period.toFixed(2)}), width ${line.widthCssPx} ` +
              `(expected ${width.toFixed(2)}), peak ${line.peakOpacity}, sampled ${line.sampledLengthCssPx}`;
            testInfo.annotations.push({ type: 'measurement', description: report });

            expect(line.sampledLengthCssPx, report).toBeGreaterThan(3 * period);
            expect
              .soft(Math.abs(line.periodCssPx - period), report)
              .toBeLessThanOrEqual(Math.max(PERIOD_TOLERANCE.cssPx, period * PERIOD_TOLERANCE.ratio));
            expect
              .soft(Math.abs(line.widthCssPx - width), report)
              .toBeLessThanOrEqual(Math.max(WIDTH_TOLERANCE.cssPx, width * WIDTH_TOLERANCE.ratio));
            expect.soft(line.peakOpacity, report).toBeGreaterThanOrEqual(MIN_PEAK_OPACITY);
          }
        });
      }
    }
  });
}
