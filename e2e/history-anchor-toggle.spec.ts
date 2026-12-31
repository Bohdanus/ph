import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';

// PEWORK-1882: with two new layers, switching the first one off in History was refused, because the second had been
// inserted above it. The second layer now stays. PEWORK-1914: and it keeps the name it was created with.
const layerNames = (page: Page) => page.getByTestId('layer-name');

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
  const [first] = await rows.allTextContents();
  await newLayer.click();
  await expect(rows).toHaveCount(3);
  const [second] = await rows.allTextContents();
  await expect(rows).toHaveText([second!, first!, background!]);

  // The two creations are the last two steps.
  const disable = page.getByTitle('Disable history item');
  const firstCreate = (await disable.count()) - 2;

  await disable.nth(firstCreate).click();

  await expect(rows).toHaveText([second!, background!]);

  await page.getByTitle('Enable history item').click();
  await expect(rows).toHaveText([second!, first!, background!]);
});
