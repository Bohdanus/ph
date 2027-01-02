import { expect, test, type Page } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

// PEWORK-1895: with a crop pending, Escape in the open Crop settings popover cancelled the crop and left the popover open.
const HISTORY_ROW_TITLE = 'Click to go back to this state';

async function drawPendingCrop(page: Page) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, 'crop');
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await drawLine(page, box, 120, 120, 320, 260, { steps: 8 });
  return {
    historyRows: page.getByTitle(HISTORY_ROW_TITLE),
    settings: page.getByRole('button', { name: 'Crop settings' }),
    popover: page.getByRole('menu', { name: 'Crop settings menu' }),
  };
}

test('Escape in the Crop settings popover closes it and keeps the pending crop', async ({ page }) => {
  const { historyRows, settings, popover } = await drawPendingCrop(page);
  const before = await historyRows.count();
  await settings.click();
  await page.getByLabel('Grid divisions').focus();

  await page.keyboard.press('Escape');

  await expect(popover).toHaveCount(0);
  await expect(settings).toBeFocused();
  // The draft survived, so there is still something for Enter to apply.
  await settings.blur();
  await page.keyboard.press('Enter');
  await expect(historyRows).toHaveCount(before + 1);
});

test('a second Escape, with the popover closed, cancels the crop', async ({ page }) => {
  const { historyRows, settings, popover } = await drawPendingCrop(page);
  const before = await historyRows.count();
  await settings.focus();
  await page.keyboard.press('Space');
  await expect(popover).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await page.keyboard.press('Escape');

  await settings.blur();
  await page.keyboard.press('Enter');
  await expect(historyRows, 'nothing left to apply').toHaveCount(before);
});

// PEWORK-2303: every keystroke was clamped, so deleting 10 wrote 2 and 12 could not be typed.
test('the grid count can be cleared and retyped, and Enter there leaves the crop pending', async ({ page }) => {
  const { historyRows, settings, popover } = await drawPendingCrop(page);
  const before = await historyRows.count();
  await settings.click();
  const grid = page.getByLabel('Grid divisions');

  await grid.focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await expect(grid).toHaveValue('');
  await page.keyboard.type('12');
  await expect(grid).toHaveValue('12');
  await page.keyboard.press('Enter');

  await expect(popover).toHaveCount(1);
  await expect(historyRows).toHaveCount(before);
});
