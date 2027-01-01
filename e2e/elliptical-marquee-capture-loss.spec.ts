import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { hasNoCommittedAnts, waitForCommittedAnts } from './helpers/selection-ants';
import { openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

type Point = { x: number; y: number };

async function revokeMarqueeCapture(page: Page, start: Point, end: Point) {
  await page.evaluate(() => {
    const root = document.documentElement;
    delete root.dataset.ellipseCaptureLost;
    document.addEventListener(
      'gotpointercapture',
      (capture) => {
        const target = capture.target;
        if (!(target instanceof HTMLElement)) throw new Error('Expected the marquee to capture the pointer');
        target.dataset.ellipseCaptureId = String(capture.pointerId);
        target.addEventListener(
          'lostpointercapture',
          (loss) => {
            delete target.dataset.ellipseCaptureId;
            if (loss.isTrusted && loss.pointerId === capture.pointerId && loss.buttons === 1) {
              root.dataset.ellipseCaptureLost = 'true';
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
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.locator('[data-ellipse-capture-id]').evaluate((target) => {
    const pointerId = Number(target.getAttribute('data-ellipse-capture-id'));
    if (!target.hasPointerCapture(pointerId)) throw new Error('Expected real browser capture before release');
    target.releasePointerCapture(pointerId);
  });
  await page.mouse.move(end.x + 1, end.y);
  await expect(page.locator('html')).toHaveAttribute('data-ellipse-capture-lost', 'true');
  await page.mouse.up();
}

test('native capture loss aborts elliptical marquee create and move without adding History', async ({ page }) => {
  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  await openToolFlyout(page, 'rectangular-selection');
  await selectFromFlyout(page, { toolName: 'elliptical-selection', label: 'Elliptical Marquee Tool' });
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Expected the workspace canvas to have a bounding box');
  const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const start = { x: center.x - 55, y: center.y - 40 };
  const end = { x: center.x + 55, y: center.y + 40 };
  const undo = page.getByTestId('undo-button');
  await expect(undo).toBeDisabled();

  await revokeMarqueeCapture(page, start, end);
  await expect(undo).toBeDisabled();
  expect(await hasNoCommittedAnts(page)).toBe(true);

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await page.mouse.up();
  await waitForCommittedAnts(page, 'an ordinary elliptical marquee after capture loss');
  await expect(undo).toBeEnabled();

  await revokeMarqueeCapture(page, center, { x: center.x + 25, y: center.y + 20 });
  await waitForCommittedAnts(page, 'the accepted marquee after cancelling the move');
  await undo.click();
  await expect.poll(() => hasNoCommittedAnts(page)).toBe(true);
  await expect(undo).toBeDisabled();
});
