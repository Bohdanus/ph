import { expect, test, type Page } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

// PEWORK-1884: with a crop pending, Enter on a desktop menu button applied the crop instead of opening the menu.
const HISTORY_ROW_TITLE = 'Click to go back to this state';

async function drawCrop(page: Page): Promise<void> {
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await drawLine(page, box, 120, 120, 320, 260, { steps: 8 });
}

async function openCrop(page: Page) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, 'crop');
}

test('Enter on a menu button opens the menu and leaves the pending crop alone', async ({ page }) => {
  await openCrop(page);
  const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
  const before = await historyRows.count();
  await drawCrop(page);

  await page.getByTestId('header-view-menu-button').focus();
  await page.keyboard.press('Enter');

  await expect(page.getByTestId('header-view-menu')).toBeVisible();
  await expect(historyRows, 'no crop was applied').toHaveCount(before);
});

test('Enter still applies a crop drawn after a menu button was clicked', async ({ page }) => {
  await openCrop(page);
  const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
  const before = await historyRows.count();
  const view = page.getByTestId('header-view-menu-button');
  await view.click();
  await view.click();
  await expect(view).toBeFocused();

  await drawCrop(page);
  await page.keyboard.press('Enter');

  await expect(historyRows, 'the crop was applied').toHaveCount(before + 1);
  await expect(page.getByTestId('header-view-menu')).toHaveCount(0);
});
