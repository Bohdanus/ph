import { expect, test } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getUndoButton } from './helpers/history-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

// Releasing left while another button is held sends no primary pointerup, only a pointermove.
for (const held of ['middle', 'right'] as const) {
  test(`a Draw stroke is cancelled when left is released before ${held}`, async ({ page }) => {
    await page.goto('/');
    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
    await clickToolButton(page, 'draw');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Expected the workspace canvas to have a bounding box');
    const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const clip = { x: center.x - 80, y: center.y - 60, width: 160, height: 120 };
    const undo = getUndoButton(page);
    await expect(undo).toBeDisabled();
    const blank = await page.screenshot({ clip });

    await page.mouse.move(center.x - 60, center.y);
    await page.mouse.down();
    await page.mouse.move(center.x - 20, center.y, { steps: 4 });
    await page.mouse.down({ button: held });
    await page.mouse.up();
    await page.mouse.move(center.x + 60, center.y + 40, { steps: 4 });
    await page.mouse.up({ button: held });
    await page.mouse.move(center.x + 61, center.y + 40);

    await expect.poll(async () => (await page.screenshot({ clip })).equals(blank)).toBe(true);
    await expect(undo).toBeDisabled();

    await page.mouse.move(center.x - 60, center.y - 30);
    await page.mouse.down();
    await page.mouse.move(center.x + 60, center.y - 30, { steps: 4 });
    await page.mouse.up();
    await expect(undo).toBeEnabled();
    await undo.click();
    await expect(undo).toBeDisabled();
  });
}
