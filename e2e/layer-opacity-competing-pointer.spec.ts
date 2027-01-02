import { expect, test } from './fixtures/extended-test';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-2268: a finger that lands on the desktop Opacity slider while the mouse is dragging it moves the native range,
 * and the change it fires names no pointer. The mouse's drag is the one that must be committed.
 */

test.use({ hasTouch: true });

test('a finger on the slider during a mouse drag does not change what the drag commits', async ({ page }) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
  await page.getByTestId('layers-new-layer-button').click();
  await page.getByTestId('layer-opacity-summary').click();
  const slider = page.getByRole('slider', { name: 'Layer opacity' });
  await expect(slider).toHaveValue('100');
  const box = (await slider.boundingBox())!;
  const y = box.y + box.height / 2;
  const at = (fraction: number) => box.x + box.width * fraction;

  await page.mouse.move(at(0.97), y);
  await page.mouse.down();
  await page.mouse.move(at(0.3), y, { steps: 8 });
  const dragged = await slider.inputValue();
  expect(Number(dragged)).toBeLessThan(50);

  const touch = await page.context().newCDPSession(page);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at(0.9), y }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(slider).toHaveValue(dragged);

  await page.mouse.up();
  await expect(page.getByTestId('layer-opacity-summary')).toHaveText(`${dragged}%`);
});

test('a drag that takes the focus from an open rename commits both', async ({ page }) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
  await page.getByTestId('layers-new-layer-button').click();
  await page.getByTestId('layer-opacity-summary').click();
  const slider = page.getByRole('slider', { name: 'Layer opacity' });
  await page.getByTestId('layer-row').first().locator('span.truncate').dblclick();
  const field = page.getByTestId('layer-row').first().locator('span[contenteditable="true"]');
  await field.fill('Renamed');
  await expect(field).toBeFocused();
  const box = (await slider.boundingBox())!;
  const y = box.y + box.height / 2;

  // Pressed on the track away from the thumb, where the value changes with the press itself.
  await page.mouse.move(box.x + box.width * 0.5, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.3, y, { steps: 4 });
  const dragged = await slider.inputValue();
  await page.mouse.up();

  expect(Number(dragged)).toBeLessThan(50);
  await expect(page.getByTestId('layer-opacity-summary')).toHaveText(`${dragged}%`);
  await expect(page.getByTestId('layer-row').first()).toContainText('Renamed');
});
