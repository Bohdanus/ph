import sharp from 'sharp';
import { expect, test } from './fixtures/extended-test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

// PEWORK-2038: a 7 x 5 image is shown at a fit of a hundred or more CSS px per document px. The options-bar
// thumbnail was sized in document units, under one pixel there, and `drawImage` of the 0-size surface threw from
// an effect, which blanked the whole editor.
const width = 7;
const height = 5;

for (const tool of ['brush', 'pencil'] as const) {
  test(`opening a ${width} x ${height} image with the ${tool} selected keeps the editor and its preview`, async ({
    page,
  }) => {
    const png = await sharp({ create: { width, height, channels: 4, background: { r: 200, g: 40, b: 40, alpha: 1 } } })
      .png()
      .toBuffer();

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await clickToolButton(page, tool);

    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-open-button').click();
    await expectNoDiscardPrompt(page);
    await (await chooser).setFiles({ name: 'tiny.png', mimeType: 'image/png', buffer: png });

    await expect.poll(() => readWorkspaceDocumentSize(page, 'open tiny.png')).toEqual({ width, height });
    await expectToolSelected(page, tool);
    await expect(page.locator(`#${tool}-preset`)).toBeVisible();

    // The thumbnail is the canvas in the options bar beside that select, and it has ink on it.
    const preview = page.locator(`div:has(> label[for="${tool}-preset"]) canvas`);
    await expect
      .poll(() =>
        preview.evaluate((node) => {
          const canvas = node as HTMLCanvasElement;
          const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
          return data.some((value, index) => index % 4 === 3 && value > 0);
        })
      )
      .toBe(true);
  });
}
