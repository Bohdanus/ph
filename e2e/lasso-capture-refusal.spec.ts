import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { committedAntsOutline, hasNoCommittedAnts, waitForCommittedAnts } from './helpers/selection-ants';
import { clickToolButton, verifyPrimaryTool } from './helpers/toolbar-helpers';

type Point = { x: number; y: number };

/** PEWORK-2352: a lasso press whose pointer capture the browser refuses starts no gesture and holds nothing. */

/** Makes the next `setPointerCapture` throw, as a browser that has already lost the pointer does. */
const refuseNextCapture = (page: Page) =>
  page.evaluate(() => {
    delete document.documentElement.dataset.captureRefused;
    const original = Element.prototype.setPointerCapture;
    Element.prototype.setPointerCapture = function () {
      Element.prototype.setPointerCapture = original;
      document.documentElement.dataset.captureRefused = 'true';
      throw new DOMException('refused by the test', 'InvalidStateError');
    };
  });

async function dragThrough(page: Page, points: readonly Point[]) {
  await page.mouse.move(points[0]!.x, points[0]!.y);
  await page.mouse.down();
  for (const point of points.slice(1)) await page.mouse.move(point.x, point.y, { steps: 8 });
  await page.mouse.up();
}

test('a refused capture leaves no selection, moves no selection and does not block the next press', async ({
  page,
}) => {
  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  await clickToolButton(page, 'freehand-lasso');
  await verifyPrimaryTool(page, 'freehand-lasso', 'Lasso Tool');
  const box = (await canvas.boundingBox())!;
  const at = (x: number, y: number): Point => ({ x: box.x + box.width * x, y: box.y + box.height * y });
  const loop = [at(0.3, 0.3), at(0.55, 0.3), at(0.55, 0.55), at(0.3, 0.55), at(0.3, 0.3)];
  const refused = page.locator('html[data-capture-refused="true"]');
  const undo = page.getByTestId('undo-button');
  await expect(undo).toBeDisabled();

  await refuseNextCapture(page);
  await dragThrough(page, loop);
  await expect(refused).toHaveCount(1);
  expect(await hasNoCommittedAnts(page)).toBe(true);
  await expect(undo).toBeDisabled();

  await dragThrough(page, loop);
  await waitForCommittedAnts(page, 'an ordinary lasso selection after the refusal');
  await expect(undo).toBeEnabled();
  const placed = (await committedAntsOutline(page))!;

  const move = [at(0.42, 0.42), at(0.57, 0.52)];
  await refuseNextCapture(page);
  await dragThrough(page, move);
  await expect(refused).toHaveCount(1);
  expect(await committedAntsOutline(page)).toEqual(placed);

  await dragThrough(page, move);
  await expect
    .poll(async () => (await committedAntsOutline(page))?.left ?? 0, { message: 'the selection follows a held drag' })
    .toBeGreaterThan(placed.left + box.width * 0.1);
});
