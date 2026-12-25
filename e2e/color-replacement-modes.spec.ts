import { expect, type Page, test } from './fixtures/extended-test';
import {
  type BoundingBox,
  canvasRedrawClip,
  drawLine,
  getColorAtPoint,
  getWorkspaceCanvas,
  loadImageData,
  LINE_END_X,
  LINE_START_X,
} from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { cssPointToImage } from './helpers/screenshot-scale';
import { PAINT_TOOLS_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { expectToolSelected, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

/**
 * Color Replacement's Mode on real canvas pixels. The expected colours are the W3C `SetLum`/`SetSat` results for a
 * (150, 120, 100) layer and a (40, 90, 200) foreground, computed outside the app. All four stay in gamut and lie far
 * apart, so a mode that is ignored or mistaken for another cannot pass.
 */

type Rgb = [number, number, number];

const SOURCE: Rgb = [150, 120, 100];
const EXPECTED: ReadonlyArray<{ mode: string; label: string; pixel: Rgb }> = [
  { mode: 'color', label: 'Color', pixel: [80, 130, 240] },
  { mode: 'hue', label: 'Hue', pixel: [112, 128, 162] },
  { mode: 'saturation', label: 'Saturation', pixel: [201, 105, 41] },
  { mode: 'luminosity', label: 'Luminosity', pixel: [110, 80, 60] },
];

/** The brush and the screenshot may each round a channel by a step or two. */
const CHANNEL_TOLERANCE = 3;
const PIXEL_POLL_TIMEOUT_MS = 15_000;

const STROKE_Y = 150;
const PROBE_X = 250;
const DRAG_START_X = 220;
const DRAG_END_X = 280;

async function getCanvasBox(page: Page): Promise<BoundingBox> {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('workspace canvas has no bounding box');
  return box;
}

async function readProbe(page: Page, box: BoundingBox): Promise<Rgb> {
  const clip = canvasRedrawClip(box);
  const image = await loadImageData(await page.screenshot({ clip }));
  const point = cssPointToImage(image, clip, { x: box.x + PROBE_X, y: box.y + STROKE_Y });
  const color = await getColorAtPoint(image, Math.round(point.x), Math.round(point.y), 0);
  if (!color) throw new Error('the probe is outside the screenshot');
  return [color.red, color.green, color.blue];
}

async function expectProbe(page: Page, box: BoundingBox, expected: Rgb, message: string): Promise<Rgb> {
  let seen: Rgb = [0, 0, 0];
  await expect
    .poll(
      async () => {
        seen = await readProbe(page, box);
        return Math.max(...seen.map((channel, index) => Math.abs(channel - expected[index])));
      },
      { timeout: PIXEL_POLL_TIMEOUT_MS, message }
    )
    .toBeLessThanOrEqual(CHANNEL_TOLERANCE);
  return seen;
}

async function clickHistoryButton(page: Page, testId: 'undo-button' | 'redo-button'): Promise<void> {
  const button = page.getByTestId(testId);
  await expect(button).toBeEnabled();
  await button.click();
}

test.describe('Color Replacement modes', () => {
  test.describe.configure({ timeout: PAINT_TOOLS_TEST_TIMEOUT_MS });

  test('each mode writes its own pixels, and redo replays them exactly', async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();

    await openToolFlyout(page, 'brush');
    await selectFromFlyout(page, { toolName: 'brush', label: 'Brush Tool' });
    const brushSize = page.getByRole('slider', { name: /^Size/ });
    await brushSize.fill('30');
    await expect(brushSize).toHaveValue('30');
    await setForegroundColor(page, '#967864', true);
    const sourceBox = await getCanvasBox(page);
    await drawLine(page, sourceBox, LINE_START_X, STROKE_Y, LINE_END_X, STROKE_Y, { steps: 16 });
    await expectProbe(page, sourceBox, SOURCE, 'the source stroke');

    await openToolFlyout(page, 'brush');
    await selectFromFlyout(page, { toolName: 'color-replacement', label: 'Color Replacement Tool' });
    await expectToolSelected(page, 'color-replacement');
    const modeSelect = page.locator('#color-replacement-mode');
    await expect(modeSelect).toHaveValue('color');
    await page.locator('#color-replacement-limits').selectOption('discontinuous');
    const size = page.getByRole('slider', { name: /^Size/ });
    await size.fill('30');
    await expect(size).toHaveValue('30');
    await setForegroundColor(page, '#285ac8', true);

    const box = await getCanvasBox(page);
    await page.mouse.click(box.x + PROBE_X, box.y + STROKE_Y);
    await expect(page.getByText('Sampled rgb(')).toBeVisible();

    for (const { mode, label, pixel } of EXPECTED) {
      // Color is left as the bar opens it, so the first pass is the default a user gets.
      if (mode !== 'color') await modeSelect.selectOption({ label });
      await expect(modeSelect).toHaveValue(mode);

      await drawLine(page, box, DRAG_START_X, STROKE_Y, DRAG_END_X, STROKE_Y, { steps: 12 });
      const committed = await expectProbe(page, box, pixel, `the ${label} stroke`);

      await clickHistoryButton(page, 'undo-button');
      await expectProbe(page, box, SOURCE, `the source after undoing ${label}`);
      await clickHistoryButton(page, 'redo-button');
      await expect
        .poll(() => readProbe(page, box), {
          timeout: PIXEL_POLL_TIMEOUT_MS,
          message: `redo replays the ${label} stroke`,
        })
        .toEqual(committed);
      await clickHistoryButton(page, 'undo-button');
      await expectProbe(page, box, SOURCE, 'the source before the next mode');
    }
  });
});
