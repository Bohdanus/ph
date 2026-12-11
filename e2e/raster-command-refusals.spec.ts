import path from 'node:path';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { sampleDocumentPoint } from './helpers/document-sampling';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-239: Invert, Curves and the Filter Gallery never refuse silently.
 *
 * The bedrock rule itself is unchanged (an opened photo is the document's backing image, and no
 * raster command edits it until Layer from Background converts it). What these tests pin is that
 * the user is told so, where they are looking, and that a refusal records nothing:
 *
 * - the Filter Gallery and Curves show the reason beside an Apply that is disabled for it;
 * - `Image ▸ Adjustments ▸ Invert` is disabled and names the reason underneath;
 * - `Ctrl+I`, which has no panel, puts the reason in the footer.
 *
 * History is counted as rows of the History panel, as `filter-gallery-invert.spec.ts` does, so
 * "records nothing" is a number rather than an inference from pixels.
 */
const MOD = 'Control';
const PHOTO_SIZE = { width: 960, height: 640 };
const SAMPLE = { x: 480, y: 320 };
const BACKGROUND_REASON = 'cannot change the background image. Use Layer from Background in the Layers panel first.';

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
const galleryNotice = (page: Page) => page.getByTestId('raster-command-notice');
const footerStatus = (page: Page) => page.getByTestId('footer-command-status');

/** The History row count once it has stopped changing, so a count is never read mid-commit. */
async function settledHistoryCount(page: Page): Promise<number> {
  let previous = -1;
  await expect
    .poll(
      async () => {
        const current = await historyRows(page).count();
        const stable = current === previous;
        previous = current;
        return stable;
      },
      { message: 'the History panel settles', intervals: [750], timeout: 15_000 }
    )
    .toBe(true);
  return previous;
}

async function openPhoto(page: Page, testInfo: TestInfo) {
  const fileChooserPromise = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles(path.join(testInfo.config.rootDir, 'fixtures/landscape-photo.jpg'));
  await expect.poll(() => readWorkspaceDocumentSize(page, 'photo open')).toEqual(PHOTO_SIZE);
}

async function openFilterGallery(page: Page) {
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-filter-gallery-button').click();
  await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
}

/** Opens `Image ▸ Adjustments`, checks the Invert item, and closes the menu again. */
async function expectInvertMenuItem(page: Page, reason: string | null) {
  await page.getByTestId('header-image-menu-button').click();
  await page.getByTestId('image-menu-adjustments-button').click();
  const item = page.getByTestId('image-menu-adjustments-invert-button');
  const reasonLine = page.getByTestId('image-menu-adjustments-invert-reason');
  if (reason === null) {
    await expect(item).toBeEnabled();
    await expect(reasonLine).toHaveCount(0);
  } else {
    await expect(item).toBeDisabled();
    await expect(reasonLine).toHaveText(reason);
    await expect(item).toHaveAttribute('title', reason);
  }
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('image-menu-adjustments')).toHaveCount(0);
}

async function readSample(page: Page): Promise<[number, number, number]> {
  let rgb: [number, number, number] | null = null;
  await expect
    .poll(async () => {
      const colour = await sampleDocumentPoint(page, SAMPLE.x, SAMPLE.y);
      rgb = colour ? [colour.red, colour.green, colour.blue] : null;
      return rgb !== null;
    })
    .toBe(true);
  return rgb!;
}

test.describe('Raster command refusals say why', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  test('an opened photo: the background reason everywhere, no history, then convert-then-filter works', async ({
    page,
  }, testInfo) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openPhoto(page, testInfo);
    const original = await readSample(page);

    await openFilterGallery(page);
    const before = await settledHistoryCount(page);
    const apply = page.getByTestId('filter-gallery-apply');

    // Known before any click: the panel says why, and Apply is disabled with the same reason.
    await expect(galleryNotice(page)).toHaveAttribute('data-code', 'background');
    await expect(galleryNotice(page)).toHaveText(`Filter Gallery ${BACKGROUND_REASON}`);
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(1);
    await expect(apply).toBeDisabled();
    await expect(apply).toHaveAttribute('title', `Filter Gallery ${BACKGROUND_REASON}`);
    expect(await readSample(page), 'the refused filter is not previewed').toEqual(original);
    await expect(historyRows(page), 'the refused filter records nothing').toHaveCount(before);

    // Ctrl+I has no panel, so the reason goes to the footer, which keeps its height for it.
    await expect(footerStatus(page)).toHaveCount(0);
    const footerHeight = (await page.locator('[data-chrome="footer"]').boundingBox())?.height;
    await page.keyboard.press(`${MOD}+i`);
    await expect(footerStatus(page)).toHaveAttribute('data-code', 'background');
    expect((await page.locator('[data-chrome="footer"]').boundingBox())?.height, 'no layout shift').toBe(footerHeight);
    await expect(footerStatus(page)).toHaveText(`Invert ${BACKGROUND_REASON}`);
    await expect(historyRows(page), 'the refused Ctrl+I records nothing').toHaveCount(before);
    expect(await readSample(page), 'the refused Ctrl+I changes no pixel').toEqual(original);

    // The menu item is disabled and names the same reason.
    await expectInvertMenuItem(page, `Invert ${BACKGROUND_REASON}`);

    // Convert, then filter: the reasons go, and Apply records exactly one state.
    await page.getByTestId('layers-convert-background-button').click();
    await expect(page.getByTestId('layers-convert-background-button')).toHaveCount(0);
    await expect(galleryNotice(page)).toHaveCount(0);
    await expect(footerStatus(page), 'the footer reason retires once the document moves on').toHaveCount(0);
    await page.getByTestId('filter-gallery-cancel').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
    const converted = await settledHistoryCount(page);
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(apply).toBeEnabled();
    await apply.click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
    await expect(historyRows(page), 'Apply records exactly one history state').toHaveCount(converted + 1);
    await expect(historyRows(page).first()).toContainText('filter');
    await expect
      .poll(async () => {
        const inverted = await readSample(page);
        return inverted.every((channel, index) => Math.abs(channel - (255 - original[index]!)) <= 1);
      }, 'the converted layer is inverted')
      .toBe(true);
    await expectInvertMenuItem(page, null);

    // A locked layer: the same three surfaces, each with the lock reason, and nothing recorded.
    const lockedReason = 'cannot change a locked layer. Unlock it in the Layers panel first.';
    // The Layers panel's Lock row names the active layer, which keeps the photo's file name.
    await page.getByRole('button', { name: /^Lock landscape-photo/ }).click();
    await expect(page.getByRole('button', { name: /^Unlock landscape-photo/ })).toBeVisible();
    const locked = await settledHistoryCount(page);
    await expect(galleryNotice(page)).toHaveAttribute('data-code', 'locked');
    await expect(galleryNotice(page)).toHaveText(`Filter Gallery ${lockedReason}`);
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(apply).toBeDisabled();
    await page.keyboard.press(`${MOD}+i`);
    await expect(footerStatus(page)).toHaveAttribute('data-code', 'locked');
    await expect(footerStatus(page)).toHaveText(`Invert ${lockedReason}`);
    await expectInvertMenuItem(page, `Invert ${lockedReason}`);
    await expect(historyRows(page), 'the locked layer records nothing').toHaveCount(locked);
  });

  test('a New Image above the pixel limit names the limit and the layer size', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-new-button').click();
    await expectNoDiscardPrompt(page);
    await expect(page.getByTestId('new-image-dialog')).toBeVisible();
    await page.getByTestId('new-image-width-input').fill('4100');
    await page.getByTestId('new-image-height-input').fill('4100');
    await page.getByTestId('new-image-dialog-submit-button').click();
    await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
    await expect(page.getByTestId('footer-dimensions')).toContainText('4100 × 4100 px');
    await openFilterGallery(page);
    const before = await settledHistoryCount(page);

    // The limit and the size, formatted with the page's own grouping separator. The size rule is
    // checked before the background rule: converting such a layer would only meet the limit.
    const limitText = /works on layers up to 16\D?777\D?216 pixels\. This layer has 16\D?810\D?000 pixels\./;
    await page.keyboard.press(`${MOD}+i`);
    await expect(footerStatus(page)).toHaveAttribute('data-code', 'over-pixel-limit');
    await expect(footerStatus(page)).toHaveText(new RegExp(`^Invert ${limitText.source}$`));

    await expect(galleryNotice(page)).toHaveAttribute('data-code', 'over-pixel-limit');
    await expect(galleryNotice(page)).toHaveText(new RegExp(`^Filter Gallery ${limitText.source}$`));
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(page.getByTestId('filter-gallery-apply')).toBeDisabled();
    await expect(historyRows(page), 'the refusals record nothing').toHaveCount(before);
  });
});
