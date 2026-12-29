import { expect, test, type Page } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

// PEWORK-1884, PEWORK-1887: with a crop pending, Enter on a desktop header button applied the crop instead of doing
// what the button does.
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

/** Two new layers, so that there is something to undo, then the crop tool. */
async function openCropWithHistory(page: Page) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
  const before = await historyRows.count();
  await page.getByTestId('layers-new-layer-button').click();
  await page.getByTestId('layers-new-layer-button').click();
  await expect(historyRows).toHaveCount(before + 2);
  await clickToolButton(page, 'crop');
  return { historyRows, rows: before + 2 };
}

test('Enter on Undo and Redo moves through the history and applies no crop', async ({ page }) => {
  const { historyRows, rows } = await openCropWithHistory(page);
  await drawCrop(page);
  await expect(getRedoButton(page)).toBeDisabled();

  await getUndoButton(page).focus();
  await page.keyboard.press('Enter');
  await expect(getRedoButton(page)).toBeEnabled();
  await expect(historyRows, 'no crop was applied').toHaveCount(rows);

  await getRedoButton(page).focus();
  await page.keyboard.press('Enter');
  await expect(getRedoButton(page)).toBeDisabled();
  await expect(historyRows, 'no crop was applied').toHaveCount(rows);
});

test('Enter still applies a crop drawn after Undo was clicked', async ({ page }) => {
  const { historyRows, rows } = await openCropWithHistory(page);
  await getUndoButton(page).click();
  await expect(getRedoButton(page)).toBeEnabled();

  await drawCrop(page);
  await page.keyboard.press('Enter');

  // The crop replaces the undone step: had Enter gone to Undo again, Redo would still be enabled.
  await expect(getRedoButton(page)).toBeDisabled();
  await expect(historyRows).toHaveCount(rows);
});

test('Enter on the theme toggle changes the theme and applies no crop', async ({ page }) => {
  await openCrop(page);
  const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
  const before = await historyRows.count();
  await drawCrop(page);
  const html = page.locator('html');
  const theme = await html.getAttribute('class');

  await page.getByTestId('theme-toggle-button').focus();
  await page.keyboard.press('Enter');

  await expect(html).not.toHaveAttribute('class', theme ?? '');
  await expect(historyRows, 'no crop was applied').toHaveCount(before);
});

test('Enter on the tablet layers panel toggle opens the panel and applies no crop', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await openCrop(page);
  await drawCrop(page);
  const toggle = page.getByTestId('right-panel-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');

  await toggle.focus();
  await page.keyboard.press('Enter');

  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTitle(HISTORY_ROW_TITLE), 'no crop was applied').toHaveCount(1);
});
