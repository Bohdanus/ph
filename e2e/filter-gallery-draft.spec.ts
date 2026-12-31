import { expect, test } from './fixtures/extended-test';
import { getUndoButton, newestOf } from './helpers/history-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import {
  CYAN,
  BLUE,
  YELLOW,
  addInvert,
  apply,
  cancel,
  entries,
  expectLayers,
  historyRows,
  previewInvertOnA,
  selectLayer,
  twoLayers,
} from './helpers/filter-gallery-layers';

/**
 * PEWORK-240: a Filter Gallery stack is a draft on the layer it was first previewed on.
 *
 * The document is the shared two-layer one (`helpers/filter-gallery-layers.ts`): cyan A over the
 * left half and yellow B over the right half of the split red/blue PNG, read exactly at each
 * layer's own point.
 */
test.describe('Filter Gallery: the draft belongs to its layer', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  test('Cancel: selecting B discards A’s draft, and Cancel then cancels only B’s own draft', async ({
    page,
  }, testInfo) => {
    const { b, before } = await twoLayers(page, testInfo);
    await previewInvertOnA(page);

    await selectLayer(page, b);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'A shows its own pixels again and B is untouched');
    await expect(entries(page), 'the stack is emptied').toHaveCount(0);
    await expect(apply(page), 'Apply waits for a filter on B').toBeDisabled();
    await expect(cancel(page), 'there is nothing left to cancel').toBeDisabled();
    await expect(historyRows(page), 'nothing is recorded').toHaveCount(before);

    await addInvert(page);
    await expectLayers(page, { a: CYAN, b: BLUE }, 'the new draft previews on B only');
    await cancel(page).click();
    await expect(entries(page)).toHaveCount(0);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'Cancel restores B and leaves A');
    await expect(historyRows(page), 'nothing is recorded').toHaveCount(before);
  });

  test('Apply: after selecting B, Apply commits only a filter added for B, as one state', async ({
    page,
  }, testInfo) => {
    const { b, before } = await twoLayers(page, testInfo);
    await previewInvertOnA(page);

    await selectLayer(page, b);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'A shows its own pixels again');
    await expect(apply(page)).toBeDisabled();
    await expect(historyRows(page)).toHaveCount(before);

    await addInvert(page);
    await expectLayers(page, { a: CYAN, b: BLUE }, 'the new draft previews on B only');
    await apply(page).click();
    await expect(entries(page)).toHaveCount(0);
    await expectLayers(page, { a: CYAN, b: BLUE }, 'Apply commits B and leaves A');
    await expect(historyRows(page), 'Apply records exactly one state').toHaveCount(before + 1);
    await expect(newestOf(historyRows(page))).toContainText('filter');

    await getUndoButton(page).click();
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'one undo removes it, and A was never changed');
    await expect(historyRows(page)).toHaveCount(before + 1);
  });

  test('switching tools discards the draft instead of committing it', async ({ page }, testInfo) => {
    const { before } = await twoLayers(page, testInfo);
    await previewInvertOnA(page);

    await expect(page.getByTestId('filter-gallery-add-adjustment.invert')).toBeFocused();
    await page.keyboard.press('v');
    await expect(page.getByTestId('filter-gallery-panel')).toHaveCount(0);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'A shows its own pixels again');
    await expect(historyRows(page), 'the switch records nothing').toHaveCount(before);

    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-filter-gallery-button').click();
    await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
    await expect(entries(page), 'the gallery reopens empty').toHaveCount(0);
    await expect(apply(page)).toBeDisabled();
  });
});
