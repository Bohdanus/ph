import { expect, test } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

/**
 * Magic Eraser on the Background turns it into an ordinary layer and erases it in one step. The conversion must not
 * paint from the Background it has just replaced: that logged "skipped layer without bitmap", which the console check
 * of every test refuses, and left the layer out of one frame.
 */
test('Magic Eraser erases the Background cleanly, and Undo brings it back', async ({ page }) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
  const canvas = getWorkspaceCanvas(page);
  const pixel = () =>
    canvas.evaluate((element) =>
      Array.from((element as HTMLCanvasElement).getContext('2d')!.getImageData(400, 300, 1, 1).data)
    );
  await expect.poll(pixel).toEqual([255, 255, 255, 255]);
  const fromBackground = page.getByRole('button', { name: 'Layer from Background' });
  await expect(fromBackground).toBeVisible();

  await clickToolButton(page, 'magic-eraser');
  await expectToolSelected(page, 'magic-eraser');
  const box = (await canvas.boundingBox())!;
  const at = documentToCanvasOffset(box, 400, 300);
  await page.mouse.click(box.x + at.x, box.y + at.y);

  await expect.poll(pixel).toEqual([0, 0, 0, 0]);
  await expect(fromBackground).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(pixel).toEqual([255, 255, 255, 255]);
  await expect(fromBackground).toBeVisible();
});
