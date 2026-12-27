import { readFile } from 'node:fs/promises';
import { readPsd } from 'ag-psd';

import { expect, test, type Page } from './fixtures/extended-test';
import {
  exportFormats,
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
} from './export/helpers';
import { acceptDiscardPrompt, acceptDiscardPromptIfPresent } from './helpers/discard-prompt';
import { getUndoButton } from './helpers/history-helpers';

/** PEWORK-1315: the document's pixels per inch, from New through Image Size, files and Undo. */
async function openImageSize(page: Page) {
  await page.getByTestId('header-image-menu-button').click();
  await page.getByTestId('image-menu-image-size-button').click();
  await expect(page.getByRole('dialog', { name: 'Image Size' })).toBeVisible();
}
const resolution = (page: Page) => page.getByTestId('image-size-resolution-input');
const setResolution = async (page: Page, value: string) => {
  await resolution(page).fill(value);
  await page.getByRole('button', { name: 'OK', exact: true }).click();
};
const cancel = (page: Page) => page.getByRole('button', { name: 'Cancel' }).click();

async function save(page: Page, extension: string) {
  const format = exportFormats.find((entry) => entry.extension === extension)!;
  await openSaveDialog(page);
  await fillSaveDialog(page, 'resolution', format.label);
  const download = await submitSaveDialogForDownload(page, format);
  return readFile(await download.path());
}

/**
 * Opens a file over a document that has unsaved changes, so the guard must ask: the prompt is awaited until it shows and
 * answered, not looked for once for half a second, and the chooser wait is joined with the menu flow so that an early failure
 * there cannot leave it rejecting after the test has ended.
 */
async function open(page: Page, name: string, mimeType: string, buffer: Buffer) {
  await page.getByTestId('header-file-menu-button').click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    (async () => {
      await page.getByTestId('header-file-open-button').click();
      await acceptDiscardPrompt(page);
    })(),
  ]);
  await chooser.setFiles({ name, mimeType, buffer });
}

test('a resolution set in New survives Image Size, Undo, PNG, JPEG and PSD', async ({ page }) => {
  test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS * 2);
  await page.goto('/');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-new-button').click();
  await acceptDiscardPromptIfPresent(page);
  await page.getByTestId('new-image-preset-select').selectOption('photo-4x6');
  await page.getByTestId('new-image-dialog-submit-button').click();
  await expect(page.getByTestId('footer-dimensions')).toContainText('1200');

  await openImageSize(page);
  await expect(resolution(page)).toHaveValue('300');
  await page.getByLabel('Resample').selectOption('off');
  await expect(page.getByTestId('image-size-width-input')).toHaveValue('4');
  await resolution(page).fill('150');
  await expect(page.getByTestId('image-size-width-input')).toHaveValue('8');
  await expect(page.getByTestId('image-size-new')).toHaveText('1200 × 1800 px');
  await page.getByRole('button', { name: 'OK', exact: true }).click();

  await getUndoButton(page).click();
  await openImageSize(page);
  await expect(resolution(page)).toHaveValue('300');
  await setResolution(page, '240');

  const png = await save(page, '.png');
  // 240 ppi in whole pixels per metre, from the pHYs chunk right after the header.
  expect(png.toString('latin1', 37, 41)).toBe('pHYs');
  expect(png.readUInt32BE(41)).toBe(9449);
  const jpeg = await save(page, '.jpeg');
  expect([jpeg[13], jpeg.readUInt16BE(14), jpeg.readUInt16BE(16)]).toEqual([1, 240, 240]);
  const psd = await save(page, '.psd');
  const { imageResources } = readPsd(psd, {
    skipLayerImageData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  });
  expect(imageResources?.resolutionInfo?.horizontalResolution).toBe(240);

  await openImageSize(page);
  await setResolution(page, '100');
  for (const [name, type, file] of [
    ['from-png.png', 'image/png', png],
    ['from-jpeg.jpg', 'image/jpeg', jpeg],
    ['from-psd.psd', 'image/vnd.adobe.photoshop', psd],
  ] as const) {
    await open(page, name, type, file);
    // The opened file is the active document before anything is read from it: a raster file arrives as one layer named after
    // it, and the replaced document had none of that name. A PSD names its own layers, so it is read by the dialog alone.
    if (name !== 'from-psd.psd') {
      await expect(page.getByRole('button', { name: `${name} 1`, exact: true })).toBeVisible();
    }
    // The document it replaces is at 100, so 240 can only be the file's. What each look saw is kept, so that a run that never
    // sees it fails with the values, the layers and the history it did see and not with a bare timeout.
    const looks: string[] = [];
    try {
      await expect(async () => {
        await openImageSize(page);
        const value = await resolution(page).inputValue();
        looks.push(
          `${value} ppi, ${await page.getByTestId('image-size-current').textContent()}, ` +
            `${await page.getByTestId('footer-dimensions').textContent()}`
        );
        await cancel(page);
        expect(value).toBe('240');
      }).toPass({ timeout: 20_000 });
    } catch (error) {
      const history = await page.getByTitle('Click to go back to this state').allInnerTexts();
      throw new Error(
        `${name} never showed 240 ppi. Looks: ${looks.length ? looks.join(' | ') : 'none (the dialog never opened)'}. ` +
          `History: ${history.join(' / ').replace(/\s+/g, ' ')}`,
        { cause: error }
      );
    }
    await openImageSize(page);
    await expect(page.getByTestId('image-size-current')).toHaveText('1200 × 1800 px');
    if (name === 'from-psd.psd') {
      await test.info().attach('image-size-dialog', {
        body: await page.getByRole('dialog', { name: 'Image Size' }).screenshot(),
        contentType: 'image/png',
      });
    }
    await setResolution(page, '100');
  }
});
