import UTIF from 'utif';
import { expect, test } from './fixtures/extended-test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';

// PEWORK-2216: the decoding canvas is given back before the image loads, so the pixels must come from the encoded copy.
// A 4 x 3 raster with a different colour in every pixel and partial transparency in some.
const PIXELS = Array.from({ length: 12 }, (_, i) => [10 + i * 20, 250 - i * 18, 30 + i * 7, i % 3 === 0 ? 128 : 255]);

/** Where orientation 6 (turn a quarter clockwise) puts the stored pixels: 3 wide, 4 high. */
const TURNED = [8, 4, 0, 9, 5, 1, 10, 6, 2, 11, 7, 3];

for (const { orientation, size, order } of [
  { orientation: 1, size: { width: 4, height: 3 }, order: [...PIXELS.keys()] },
  { orientation: 6, size: { width: 3, height: 4 }, order: TURNED },
]) {
  test(`a TIFF with orientation ${orientation} opens with its pixels and transparency`, async ({ page }) => {
    const bytes = UTIF.encodeImage(new Uint8Array(PIXELS.flat()), 4, 3, { t274: [orientation], t338: [2] });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-open-button').click();
    await expectNoDiscardPrompt(page);
    await (await chooser).setFiles({ name: 'tiny.tif', mimeType: 'image/tiff', buffer: Buffer.from(bytes) });
    await expect.poll(() => readWorkspaceDocumentSize(page, 'open tiny.tif')).toEqual(size);

    // A canvas stores colour multiplied by alpha, so a half-transparent channel may come back 2 levels off.
    await expect
      .poll(async () => {
        const got = await getWorkspaceCanvas(page).evaluate((node) => {
          const canvas = node as HTMLCanvasElement;
          return Array.from(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data);
        });
        return order.flatMap((source, at) =>
          PIXELS[source].flatMap((want, channel) => {
            const slack = PIXELS[source][3] === 255 || channel === 3 ? 0 : 2;
            return Math.abs(got[at * 4 + channel] - want) <= slack ? [] : [{ at, channel, got: got[at * 4 + channel] }];
          })
        );
      })
      .toEqual([]);
  });
}
