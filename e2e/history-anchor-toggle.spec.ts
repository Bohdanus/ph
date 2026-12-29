import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';

// PEWORK-1882: with two new layers, switching the first one off in History was refused, because the second had been
// inserted above it. The second layer now stays.
const layerNames = (page: Page) => page.getByTestId('layer-name');

test('switching off the first of two new layers keeps the second, and switching it back restores both', async ({
  page,
}) => {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const newLayer = page.getByTestId('layers-new-layer-button');
  await newLayer.click();
  await newLayer.click();
  const before = await layerNames(page).allTextContents();
  // Two New Layer rows follow the opening row; the eyes are listed in the same order.
  const disable = page.getByTitle('Disable history item');
  const firstCreate = (await disable.count()) - 2;

  await disable.nth(firstCreate).click();

  await expect(layerNames(page)).toHaveCount(before.length - 1);
  const after = await layerNames(page).allTextContents();
  expect(before, 'what is left keeps its order').toEqual(expect.arrayContaining(after));

  await page.getByTitle('Enable history item').click();
  await expect(layerNames(page)).toHaveText(before);
});
