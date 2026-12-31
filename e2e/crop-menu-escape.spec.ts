import { expect, test, type Page } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

// PEWORK-1904: with a crop pending, Escape in an open desktop menu cancelled the crop and left the menu open.
const HISTORY_ROW_TITLE = 'Click to go back to this state';

async function drawPendingCrop(page: Page) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, 'crop');
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await drawLine(page, box, 120, 120, 320, 260, { steps: 8 });
  return {
    historyRows: page.getByTitle(HISTORY_ROW_TITLE),
    button: page.getByTestId('header-file-menu-button'),
    menu: page.getByTestId('header-file-menu'),
  };
}

for (const way of ['pointer', 'keyboard'] as const) {
  test(`Escape closes the File menu opened by ${way} and keeps the pending crop`, async ({ page }) => {
    const { historyRows, button, menu } = await drawPendingCrop(page);
    const before = await historyRows.count();
    if (way === 'pointer') await button.click();
    else {
      await button.focus();
      await page.keyboard.press('Enter');
    }
    await expect(menu).toBeVisible();

    await page.keyboard.press('Escape');

    await expect(menu).toHaveCount(0);
    await expect(button).toBeFocused();
    // The draft survived, so there is still something for Enter to apply.
    await page.getByTestId('workspace-container').focus();
    await page.keyboard.press('Enter');
    await expect(historyRows).toHaveCount(before + 1);
  });
}

test('a fresh canvas Escape, with the menu closed, cancels the crop', async ({ page }) => {
  const { historyRows, button, menu } = await drawPendingCrop(page);
  const before = await historyRows.count();
  await button.click();

  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  await page.getByTestId('workspace-container').focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await expect(historyRows, 'nothing left to apply').toHaveCount(before);
});
