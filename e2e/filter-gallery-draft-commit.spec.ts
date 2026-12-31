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
  layerRows,
  openFilterGallery,
  openSplitImage,
  previewInvertOnA,
  readPoints,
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

/**
 * PEWORK-1348: plain Copy takes what the canvas shows, and a gallery draft is on the canvas. This states what happens
 * today, not what is wanted: Layer via Copy discards the draft first, plain Copy does not. If Copy comes to take the
 * committed pixels, or to refuse, the pasted layer shows cyan and the last expectation flips.
 */
test.describe('Plain Copy with a Filter Gallery draft on the canvas', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  test('today: Copy takes the draft, and Paste after Cancel brings the discarded pixels back', async ({
    page,
  }, testInfo) => {
    const { before: opened } = await twoLayers(page, testInfo);
    await page.keyboard.press(`${MOD}+a`);
    await expect(historyRows(page), 'Select All records its selection state').toHaveCount(opened + 1);
    const before = await settledHistoryCount(page);
    await previewInvertOnA(page);

    await page.keyboard.press(`${MOD}+c`);
    await expect(entries(page), 'Copy leaves the draft in the gallery').toHaveCount(1);
    await expect(historyRows(page), 'Copy records nothing').toHaveCount(before);

    await cancel(page).click();
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'Cancel discards the draft');
    await expect(historyRows(page), 'Cancel records nothing').toHaveCount(before);

    await page.keyboard.press(`${MOD}+v`);

    await expect(layerRows(page)).toHaveCount(4);
    await expect(historyRows(page), 'one state: the pasted layer').toHaveCount(before + 1);
    await expectLayers(page, { a: RED, b: YELLOW }, 'the pasted layer holds the draft that Cancel discarded');
  });
});
