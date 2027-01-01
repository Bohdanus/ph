import { expect, type Page, test } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { sampleDocumentPoint } from './helpers/document-sampling';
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

const colourAtPoint = async (page: Page): Promise<string> => {
  const pixel = await sampleDocumentPoint(page, POINT.x, POINT.y);
  if (!pixel) return 'none';
  const { red, green, blue } = pixel;
  if (Math.min(red, green, blue) > 240) return 'white';
  if (red > 170 && green < 40 && blue < 40) return 'red';
  return 'other';
};

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });

for (const tool of ['paint-bucket', 'magic-eraser'] as const) {
  test(`${tool} at Opacity 0% writes nothing, and at 100% writes one state`, async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    await page.goto('/');
    await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
    await expect.poll(() => colourAtPoint(page)).toBe('white');
    const lock = page.getByRole('button', { name: /^Lock solid/i });

    await clickToolButton(page, tool);
    await expectToolSelected(page, tool);
    if (tool === 'paint-bucket') {
      // The bucket keeps off the Background, so it gets a layer of its own to fill.
      await page.getByTestId('layers-new-layer-button').click();
      await setForegroundColor(page, '#cc0000', true);
    }
    const before = await historyRows(page).count();
    const opacity = page.getByRole('slider', { name: /^Opacity/ });

    await opacity.fill('0');
    await expect(opacity).toHaveValue('0');
    await clickDocument(page);

    // The 100% click below is accepted after this one, so a state the first had added would be counted with it.
    await opacity.fill('100');
    await expect(historyRows(page)).toHaveCount(before);
    await expect.poll(() => colourAtPoint(page)).toBe('white');
    if (tool === 'magic-eraser') await expect(lock, 'still the Background').toBeDisabled();

    await clickDocument(page);
    await expect(historyRows(page)).toHaveCount(before + 1);
    await expect.poll(() => colourAtPoint(page)).toBe(tool === 'paint-bucket' ? 'red' : 'other');
  });
}
