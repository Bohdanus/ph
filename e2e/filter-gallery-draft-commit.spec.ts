import { expect, test, type Page } from './fixtures/extended-test';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import {
  BLUE,
  CYAN,
  MOD,
  RED,
  YELLOW,
  addInvert,
  apply,
  buildTwoLayers,
  cancel,
  entries,
  expectLayers,
  historyRows,
  layerRow,
  layerRows,
  openFilterGallery,
  openSplitImage,
  previewInvertOnA,
  readPoints,
  selectLayer,
  settledHistoryCount,
  twoLayers,
} from './helpers/filter-gallery-layers';

/**
 * PEWORK-261: the layer commands that flush pending previews before they act must not record a
 * Filter Gallery draft.
 *
 * New Layer, Layer via Copy (Ctrl+J) and Layer from Background each run an unscoped
 * `commitDirtyTool()` first, which publishes every pending preview as a history state. That is
 * right for a Brightness/Contrast preview (the control below) and wrong for the gallery, whose
 * stack is a draft that only Apply commits (PEWORK-240). Each command must instead leave the
 * draft's layer with its own pixels, record no filter state, and leave the gallery's stack empty.
 *
 * The document is the shared two-layer one (`helpers/filter-gallery-layers.ts`): cyan A over the
 * left half and yellow B over the right half of the split red/blue PNG.
 */

const newLayerButton = (page: Page) => page.getByTestId('layers-new-layer-button');
const filterRows = (page: Page) => historyRows(page).filter({ hasText: /filter/i });

/** The gallery's stack is empty and Apply waits for a filter. */
async function expectEmptyGallery(page: Page) {
  await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
  await expect(entries(page), 'the stack is emptied').toHaveCount(0);
  await expect(apply(page), 'Apply waits for a filter').toBeDisabled();
}

test.describe('Layer commands discard a Filter Gallery draft instead of recording it', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  test('New Layer: A keeps its own pixels, only the new layer is recorded, the stack is empty', async ({
    page,
  }, testInfo) => {
    const { before } = await twoLayers(page, testInfo);
    await previewInvertOnA(page);

    await newLayerButton(page).click();

    await expect(layerRows(page)).toHaveCount(4);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'A shows its own pixels, not the draft');
    await expect(historyRows(page), 'one state: the new layer').toHaveCount(before + 1);
    await expect(filterRows(page), 'no filter state').toHaveCount(0);
    await expectEmptyGallery(page);
  });

  test('Layer via Copy (Ctrl+J): the copy holds A’s own pixels, and no filter state is recorded', async ({
    page,
  }, testInfo) => {
    const { before: opened } = await twoLayers(page, testInfo);
    // Select All works with the gallery open (the marching ants are drawn only by selection tools).
    await page.keyboard.press(`${MOD}+a`);
    await expect(historyRows(page), 'Select All records its selection state').toHaveCount(opened + 1);
    const before = await settledHistoryCount(page);
    await previewInvertOnA(page);

    await page.keyboard.press(`${MOD}+j`);

    await expect(layerRows(page)).toHaveCount(4);
    // The copy sits above A at the same place: red here would be the draft, committed and copied.
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'the copy and A show A’s own pixels');
    await expect(historyRows(page), 'one state: the copied layer').toHaveCount(before + 1);
    await expect(filterRows(page), 'no filter state').toHaveCount(0);
    await expectEmptyGallery(page);
  });

  test('Layer from Background: the Background’s draft is not recorded into the conversion', async ({
    page,
  }, testInfo) => {
    await openSplitImage(page, testInfo);
    await openFilterGallery(page);
    const before = await settledHistoryCount(page);
    await addInvert(page);
    await expect(entries(page)).toHaveCount(1);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'the draft previews on the Background, in place');

    await page.getByTestId('layers-convert-background-button').click();

    await expect(page.getByTestId('layers-convert-background-button')).toHaveCount(0);
    await expect(layerRows(page)).toHaveCount(1);
    await expectLayers(page, { a: RED, b: BLUE }, 'the converted layer holds the image’s own pixels');
    await expect(historyRows(page), 'one state: the conversion').toHaveCount(before + 1);
    await expect(filterRows(page), 'no filter state').toHaveCount(0);
    await expectEmptyGallery(page);
  });

  test('control: New Layer still commits a Brightness/Contrast preview, as before', async ({ page }, testInfo) => {
    await buildTwoLayers(page, testInfo);
    await page.getByTestId('header-image-menu-button').click();
    await page.getByTestId('image-menu-adjustments-button').click();
    await page.getByTestId('image-menu-adjustments-brightness-contrast-button').click();
    const brightness = page.getByRole('slider', { name: /Brightness/ });
    await expect(brightness).toBeVisible();
    const before = await settledHistoryCount(page);

    await brightness.fill('-20');
    await expect(brightness).toHaveValue('-20');
    await expect
      .poll(async () => (await readPoints(page)).a, { message: 'the preview darkens A' })
      .not.toEqual([...CYAN]);
    const previewed = (await readPoints(page)).a;
    await expect(historyRows(page), 'a live preview records nothing').toHaveCount(before);

    await newLayerButton(page).click();

    await expect(layerRows(page)).toHaveCount(4);
    await expect(historyRows(page), 'the preview and the new layer are both recorded').toHaveCount(before + 2);
    await expect
      .poll(async () => (await readPoints(page)).a, { message: 'A keeps the committed pixels' })
      .toEqual(previewed);
  });
});

const copyRefusal = (page: Page) => page.getByTestId('footer-command-status');
const REFUSAL = 'Apply or cancel the filter before copying.';

/**
 * PEWORK-2046: plain Copy takes what the canvas shows, and a gallery draft is on the canvas, so Copy is refused while the
 * draft is pending. Layer via Copy, above, discards the draft instead.
 */
test.describe('Plain Copy with a Filter Gallery draft on the canvas', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 3 });

  test('Copy is refused until Apply or Cancel, keeps the earlier clipboard, and works again after either', async ({
    page,
  }, testInfo) => {
    const { a, b } = await twoLayers(page, testInfo);
    const hideB = () => layerRow(page, b).getByRole('button', { name: 'Hide layer' }).click();
    const showB = () => layerRow(page, b).getByRole('button', { name: 'Show layer' }).click();
    // An earlier Copy taken with B hidden (cyan | blue) differs from the draft (red | yellow) and from the accepted
    // document (cyan | yellow), so each Paste below names the Copy it came from.
    await hideB();
    await expectLayers(page, { a: CYAN, b: BLUE }, 'B is hidden');
    await page.keyboard.press(`${MOD}+a`);
    await page.keyboard.press(`${MOD}+c`);
    await showB();
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'B is shown again');
    const before = await settledHistoryCount(page);
    await previewInvertOnA(page);

    await page.keyboard.press(`${MOD}+c`);
    await expect(copyRefusal(page), 'the refusal says why').toHaveText(REFUSAL);
    await expect(entries(page), 'the draft stays in the gallery').toHaveCount(1);
    await expectLayers(page, { a: RED, b: YELLOW }, 'the draft still previews');
    await expect(historyRows(page), 'the refused Copy records nothing').toHaveCount(before);

    await cancel(page).click();
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'Cancel discards the draft');
    await expect(copyRefusal(page), 'the reason leaves with the draft').toHaveCount(0);
    await page.keyboard.press(`${MOD}+v`);
    await expect(layerRows(page)).toHaveCount(4);
    await expect(historyRows(page), 'one state: the pasted layer').toHaveCount(before + 1);
    await expectLayers(page, { a: CYAN, b: BLUE }, 'the clipboard still holds the earlier Copy');
    await page.keyboard.press(`${MOD}+z`);
    await expect(layerRows(page)).toHaveCount(3);

    await page.keyboard.press(`${MOD}+c`);
    await hideB();
    await expectLayers(page, { a: CYAN, b: BLUE }, 'B is hidden before the Paste');
    await page.keyboard.press(`${MOD}+v`);
    await expect(layerRows(page)).toHaveCount(4);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'a Copy after Cancel holds the accepted pixels');
    await page.keyboard.press(`${MOD}+z`);
    await expect(layerRows(page)).toHaveCount(3);
    await showB();
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'back to the two layers');

    // Undoing a Paste does not choose A again, and the draft goes on the active layer.
    await selectLayer(page, a);
    const beforeApply = await settledHistoryCount(page);
    await previewInvertOnA(page);
    await page.keyboard.press(`${MOD}+c`);
    await expect(copyRefusal(page)).toHaveText(REFUSAL);
    await apply(page).click();
    await expect(historyRows(page), 'Apply records the filter').toHaveCount(beforeApply + 1);
    await expect(copyRefusal(page), 'the reason leaves with the draft').toHaveCount(0);
    await page.keyboard.press(`${MOD}+c`);
    await page.keyboard.press(`${MOD}+z`);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'the filter is undone');
    await page.keyboard.press(`${MOD}+v`);
    await expect(layerRows(page)).toHaveCount(4);
    await expectLayers(page, { a: RED, b: YELLOW }, 'a Copy after Apply holds the applied pixels');
  });

  for (const locked of ['before', 'after'] as const) {
    test(`a layer locked ${locked} Invert is added: Copy works again once the filter is deleted`, async ({
      page,
    }, testInfo) => {
      const { a } = await twoLayers(page, testInfo);
      await page.keyboard.press(`${MOD}+a`);
      // The lock toggle belongs to the active layer, which is A.
      await expect(layerRow(page, a)).toBeVisible();
      const lock = () => page.getByTitle('Lock all layer properties').click();
      if (locked === 'before') await lock();
      await addInvert(page);
      await expect(entries(page)).toHaveCount(1);
      if (locked === 'after') await lock();
      await expect(page.getByTitle('Unlock layer', { exact: true }), 'the layer is locked').toBeVisible();
      await expect(apply(page)).toBeDisabled();
      await page.keyboard.press(`${MOD}+c`);
      await expect(copyRefusal(page)).toHaveText(REFUSAL);

      await entries(page).getByRole('button', { name: 'Delete Invert' }).click();

      await expectEmptyGallery(page);
      await expect(cancel(page)).toBeDisabled();
      await expect(copyRefusal(page), 'nothing is left to Apply or Cancel').toHaveCount(0);
      await page.keyboard.press(`${MOD}+c`);
      await expect(copyRefusal(page)).toHaveCount(0);
      const before = await settledHistoryCount(page);
      await page.keyboard.press(`${MOD}+v`);
      await expect(layerRows(page)).toHaveCount(4);
      await expect(historyRows(page), 'the Copy reached the clipboard').toHaveCount(before + 1);
    });
  }

  test('a selection tool’s Copy button takes the accepted pixels: choosing the tool discards the draft', async ({
    page,
  }, testInfo) => {
    await twoLayers(page, testInfo);
    await page.keyboard.press(`${MOD}+a`);
    const before = await settledHistoryCount(page);
    await previewInvertOnA(page);

    await page.keyboard.press('m');
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'leaving the gallery discards the draft');
    await page.getByRole('button', { name: 'Copy', exact: true }).click();
    await page.keyboard.press(`${MOD}+v`);

    await expect(layerRows(page)).toHaveCount(4);
    await expect(historyRows(page), 'one state: the pasted layer').toHaveCount(before + 1);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'the draft never reached the clipboard');
  });
});
