import { expect, test } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas, loadImageData, viewportClip } from './helpers/canvas-helpers';
import { waitForCanvasPixels } from './helpers/canvas-redraw';
import { setForegroundColor } from './helpers/color-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

const hasBluePixel = async (screenshot: Buffer) => {
  const { data } = await loadImageData(screenshot);
  for (let index = 0; index < data.length; index += 4) {
    if (data[index + 3] > 0 && data[index + 2] > 180 && data[index] < 100 && data[index + 1] < 100) return true;
  }
  return false;
};

test.describe('Clone Stamp Aligned', () => {
  test('a later stroke reads at the offset the first stroke fixed, wherever it is pressed', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
    const getCanvasBox = async () => {
      const box = await canvas.boundingBox();
      if (!box) throw new Error('workspace canvas has no bounding box');
      return box;
    };

    // One long line, then erased back to the ink at its right end. The layer keeps the line's
    // extent, so every point used below is inside the raster the Clone Stamp writes.
    await clickToolButton(page, 'draw');
    let box = await getCanvasBox();
    const drawSize = page.getByRole('slider', { name: /^Size/ });
    await drawSize.fill('12');
    await expect(drawSize).toHaveValue('12');
    await setForegroundColor(page, '#0000ff', true);
    await drawLine(page, box, 150, 200, 370, 200, { steps: 20 });

    await clickToolButton(page, 'eraser');
    const eraserSize = page.getByRole('slider', { name: /^Size/ });
    await eraserSize.fill('30');
    await expect(eraserSize).toHaveValue('30');
    const eraserHardness = page.getByRole('slider', { name: /^Hardness/ });
    await eraserHardness.fill('100');
    await expect(eraserHardness).toHaveValue('100');
    box = await getCanvasBox();
    await drawLine(page, box, 140, 200, 315, 200, { steps: 20 });

    await clickToolButton(page, 'clone-stamp');
    await page.getByRole('checkbox', { name: 'Aligned' }).check();
    const size = page.locator('#clone-stamp-size');
    await size.fill('10');
    await expect(size).toHaveValue('10');
    box = await getCanvasBox();
    const inkClip = viewportClip({ x: box.x + 342, y: box.y + 197, width: 6, height: 6 });
    await waitForCanvasPixels(page, inkClip, hasBluePixel, { description: 'the surviving source ink' });
    const targetClip = viewportClip({ x: box.x + 212, y: box.y + 197, width: 6, height: 6 });
    await waitForCanvasPixels(page, targetClip, async (shot) => !(await hasBluePixel(shot)), {
      description: 'the erased target',
    });

    await page.keyboard.down('Alt');
    await page.mouse.click(box.x + 300, box.y + 200);
    await page.keyboard.up('Alt');

    // First stroke: fixes the offset at +130. It copies the empty source point.
    await page.mouse.click(box.x + 170, box.y + 200);
    // Leaving the tool unmounts it, so what the second stroke reads at must have been stored.
    await clickToolButton(page, 'eraser');
    await expect(size).toBeHidden();
    await clickToolButton(page, 'clone-stamp');
    await expect(page.getByRole('checkbox', { name: 'Aligned' })).toBeChecked();
    box = await getCanvasBox();
    // Second stroke, 45 px further right: aligned, so it reads 45 px further right too, from the ink.
    await page.mouse.click(box.x + 215, box.y + 200);

    await waitForCanvasPixels(page, targetClip, hasBluePixel, { description: 'the ink cloned at the same offset' });
  });
});
