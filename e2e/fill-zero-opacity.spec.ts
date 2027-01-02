import { expect, type Page, test } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

/**
 * PEWORK-2269: Opacity 0% is a setting the Bucket and Magic Eraser toolbar offers, and a click with it can change nothing.
 * It must add no History state and leave the Background a Background; the same click at 100% is the control.
 */

const POINT = { x: 400, y: 300 };

const clickDocument = async (page: Page) => {
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  const at = documentToCanvasOffset(box, POINT.x, POINT.y);
  await page.mouse.click(box.x + at.x, box.y + at.y);
};

/** The workspace canvas's own pixel at the point, transparency included, which a screenshot cannot show. */
const pixelAtPoint = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((element, { x, y }) => {
    const canvas = element as HTMLCanvasElement;
    return Array.from(canvas.getContext('2d')!.getImageData(x, y, 1, 1).data);
  }, POINT);

const WHITE = [255, 255, 255, 255];
const FILLED = [204, 0, 0, 255];
const ERASED = [0, 0, 0, 0];

const historyRows = (page: Page) => page.locator('[data-history-id]');

for (const tool of ['paint-bucket', 'magic-eraser'] as const) {
  test(`${tool} at Opacity 0% writes nothing, and at 100% writes one state`, async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await page.goto('/');
    await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
    await expect.poll(() => pixelAtPoint(page)).toEqual(WHITE);
    // The point is read in backing pixels, which are the document's only at this size.
    expect(
      await getWorkspaceCanvas(page).evaluate((element) => [
        (element as HTMLCanvasElement).width,
        (element as HTMLCanvasElement).height,
      ])
    ).toEqual([800, 600]);
    // Offered only while the selected layer is the Background.
    const fromBackground = page.getByRole('button', { name: 'Layer from Background' });
    if (tool === 'magic-eraser') await expect(fromBackground, 'starts as the Background').toBeVisible();

    await clickToolButton(page, tool);
    await expectToolSelected(page, tool);
    if (tool === 'paint-bucket') {
      // The bucket keeps off the Background, so it gets a layer of its own to fill.
      await page.getByTestId('layers-new-layer-button').click();
      await setForegroundColor(page, '#cc0000', true);
    }
    const before = await historyRows(page).count();
    expect(before).toBeGreaterThan(0);
    const opacity = page.getByRole('slider', { name: /^Opacity/ });

    await opacity.fill('0');
    await expect(opacity).toHaveValue('0');
    await clickDocument(page);

    // The 100% click below is accepted after this one, so a state the first had added would be counted with it.
    await opacity.fill('100');
    await expect(historyRows(page)).toHaveCount(before);
    await expect.poll(() => pixelAtPoint(page)).toEqual(WHITE);
    if (tool === 'magic-eraser') await expect(fromBackground, 'still the Background').toBeVisible();

    // The control erases an ordinary layer: erasing the Background itself also logs "skipped layer without bitmap",
    // with or without this change, and that message is not one to accept.
    let written = before;
    if (tool === 'magic-eraser') {
      await fromBackground.click();
      await expect(fromBackground).toHaveCount(0);
      written += 1;
      await expect(historyRows(page)).toHaveCount(written);
    }

    await clickDocument(page);
    await expect(historyRows(page)).toHaveCount(written + 1);
    await expect.poll(() => pixelAtPoint(page)).toEqual(tool === 'paint-bucket' ? FILLED : ERASED);

    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => pixelAtPoint(page)).toEqual(WHITE);
  });
}
