import { expect, test } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

// PEWORK-2310: a click with no crop pending cleared the tool args but left a zero-size box painted and hit-testable.
const HISTORY_ROW_TITLE = 'Click to go back to this state';

test('a click on a fresh Crop leaves no box behind, and the next drag draws one', async ({ page }) => {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, 'crop');
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  const overlay = page.getByTestId('crop-overhang-overlay');
  const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
  const before = await historyRows.count();

  await page.mouse.click(box.x + 120, box.y + 120);
  await expect(overlay).toHaveCount(0);

  await drawLine(page, box, 120, 120, 320, 260, { steps: 8 });
  await expect(overlay).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(historyRows).toHaveCount(before + 1);
});
