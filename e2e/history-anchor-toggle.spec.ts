import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';

// PEWORK-1882: with two new layers, switching the first one off in History was refused, because the second had been
// inserted above it. The second layer now stays.
const layerNames = (page: Page) => page.getByTestId('layer-name');

/** Layer names are numbered again on replay, so the two new layers are given names that stay with them. */
async function rename(page: Page, from: string, to: string) {
  await layerNames(page).filter({ hasText: from }).dblclick();
  const editing = page.locator('[data-testid="layer-name"][contenteditable="true"]');
  await editing.fill(to);
  await editing.press('Enter');
  await expect(layerNames(page).filter({ hasText: to })).toHaveCount(1);
}

test('switching off the first of two new layers keeps the second, and switching it back restores both', async ({
  page,
}) => {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const newLayer = page.getByTestId('layers-new-layer-button');
  const rows = layerNames(page);
  const [background] = await rows.allTextContents();
  await newLayer.click();
  await expect(rows).toHaveCount(2);
  const [unnamedFirst] = await rows.allTextContents();
  await newLayer.click();
  await expect(rows).toHaveCount(3);
  const [unnamedSecond] = await rows.allTextContents();
  await rename(page, unnamedFirst!, 'first one');
  await rename(page, unnamedSecond!, 'second one');
  await expect(rows).toHaveText(['second one', 'first one', background!]);

  // The eyes follow the steps: the two creations, then the two renames.
  const disable = page.getByTitle('Disable history item');
  const firstCreate = (await disable.count()) - 4;

  await disable.nth(firstCreate).click();

  await expect(rows).toHaveText(['second one', background!]);

  await page.getByTitle('Enable history item').click();
  await expect(rows).toHaveText(['second one', 'first one', background!]);
});
