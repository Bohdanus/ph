import { expect, test, type Page } from './fixtures/extended-test';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import {
  BLUE,
  RED,
  expectLayers,
  historyRows,
  openSplitImage,
  settledHistoryCount,
} from './helpers/filter-gallery-layers';

/**
 * PEWORK-2048: Free Transform commits each finished gesture as a change to the layer as it is now, so the bar's values
 * are spent by that commit. Kept, the next gesture applies them again: a second Mirror press sends "not mirrored",
 * which is no change, and a second quarter turn sends a half turn.
 *
 * The document is the split PNG, red on the left and blue on the right, read at one point in each half.
 */
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** Presses a control of the bar, opening "More" first where the bar has put it there. */
async function press(page: Page, name: string) {
  const target = button(page, name);
  if (!(await target.isVisible())) await page.getByRole('button', { name: 'More options' }).click();
  await target.click();
}

async function openWithTransform(page: Page, testInfo: Parameters<typeof openSplitImage>[1]) {
  await openSplitImage(page, testInfo);
  await page.getByTestId('header-edit-menu-button').click();
  await page.getByTestId('edit-menu-free-transform-button').click();
  await expect(page.getByRole('radiogroup', { name: 'Reference point location' })).toBeVisible();
  return settledHistoryCount(page);
}

test.describe('Free Transform values after a commit', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });
  // From 1280px up the Free Transform bar flickers between layouts (PEWORK-2047); at this width it holds still.
  test.use({ viewport: { width: 1152, height: 900 } });

  test('a second Mirror Horizontal press mirrors the picture back', async ({ page }, testInfo) => {
    const opened = await openWithTransform(page, testInfo);

    await press(page, 'Mirror Horizontal');
    await expectLayers(page, { a: BLUE, b: RED }, 'mirrored once');
    await expect(historyRows(page)).toHaveCount(opened + 1);
    await expect(button(page, 'Mirror Horizontal'), 'the value is spent').toHaveAttribute('aria-pressed', 'false');

    await press(page, 'Mirror Horizontal');
    await expectLayers(page, { a: RED, b: BLUE }, 'mirrored back');
    await expect(historyRows(page)).toHaveCount(opened + 2);
  });

  test('a released drag and each keyboard step are one change, and leave the slider at zero', async ({
    page,
  }, testInfo) => {
    const opened = await openWithTransform(page, testInfo);
    await page.getByRole('button', { name: 'More options' }).click();
    const slider = page.locator('#rotate-slider');
    const box = (await slider.boundingBox())!;

    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height / 2, { steps: 4 });
    await expect(slider).not.toHaveValue('0');
    await page.mouse.up();
    await expect(slider).toHaveValue('0');
    await expect(historyRows(page)).toHaveCount(opened + 1);

    await slider.press('ArrowRight');
    await expect(historyRows(page)).toHaveCount(opened + 2);
    await expect(slider).toHaveValue('0');
    await slider.press('ArrowRight');
    await expect(historyRows(page)).toHaveCount(opened + 3);
    await expect(slider).toHaveValue('0');
  });

  test('two quarter turns make a half turn', async ({ page }, testInfo) => {
    const opened = await openWithTransform(page, testInfo);

    await press(page, 'Rotate 90° Right');
    await expect(historyRows(page)).toHaveCount(opened + 1);
    await press(page, 'Rotate 90° Right');

    await expect(historyRows(page)).toHaveCount(opened + 2);
    await expectLayers(page, { a: BLUE, b: RED }, 'the halves have changed sides');
  });
});
