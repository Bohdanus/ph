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
  await page.getByTestId('workspace-container').focus();
  await page.keyboard.press('Enter');
  await expect(historyRows).toHaveCount(before + 1);
});

test('a fresh canvas Escape, with the popover closed, cancels the crop', async ({ page }) => {
  const { historyRows, settings, popover } = await drawPendingCrop(page);
  const before = await historyRows.count();
  await settings.focus();
  await page.keyboard.press('Space');
  await expect(popover).toHaveCount(1);

  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  await page.getByTestId('workspace-container').focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await expect(historyRows, 'nothing left to apply').toHaveCount(before);
});
