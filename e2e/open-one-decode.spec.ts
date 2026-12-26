import sharp from 'sharp';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { acceptDiscardPromptIfPresent } from './helpers/discard-prompt';

/**
 * PEWORK-1504: File > Open and drop never decode two files at once. The page holds the first file's
 * `createImageBitmap`, the step that publishes a decoded image, and counts the PNG blob URLs the loader makes:
 * one per file it has started to decode.
 */
type Probe = { decodes: number; release: () => void };
type ProbedWindow = Window & { __openProbe: Probe };

const HELD_WIDTH = 61;

const png = (width: number, height: number, color: string) =>
  sharp({ create: { width, height, channels: 3, background: color } })
    .png()
    .toBuffer();

const decodes = (page: Page) => page.evaluate(() => (window as unknown as ProbedWindow).__openProbe.decodes);

async function drop(page: Page, name: string, bytes: Buffer) {
  const dataTransfer = await page.evaluateHandle(
    ({ fileName, data }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(data)], fileName, { type: 'image/png' }));
      return transfer;
    },
    { fileName: name, data: [...bytes] }
  );
  await page.getByTestId('workspace-container').dispatchEvent('drop', { dataTransfer });
  await acceptDiscardPromptIfPresent(page);
}

test('a drop made while an opened file is still materialising is decoded only afterwards', async ({ page }) => {
  await page.addInitScript((heldWidth) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const probe: Probe = { decodes: 0, release };
    (window as unknown as ProbedWindow).__openProbe = probe;
    const createUrl = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (source) => {
      if (source instanceof Blob && source.type === 'image/png') probe.decodes++;
      return createUrl(source);
    };
    const createBitmap = window.createImageBitmap.bind(window);
    window.createImageBitmap = (async (...args: Parameters<typeof createImageBitmap>) => {
      const source = args[0];
      if (source instanceof HTMLImageElement && source.naturalWidth === heldWidth) await held;
      return createBitmap(...args);
    }) as typeof createImageBitmap;
  }, HELD_WIDTH);

  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();

  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await acceptDiscardPromptIfPresent(page);
  await (
    await chooser
  ).setFiles({
    name: 'first.png',
    mimeType: 'image/png',
    buffer: await png(HELD_WIDTH, 33, '#ff0000'),
  });
  await expect.poll(() => decodes(page)).toBe(1);

  await drop(page, 'second.png', await png(47, 29, '#0000ff'));
  // Read after the drop's handler has run as far as it can without the lane.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      })
  );
  expect(await decodes(page)).toBe(1);
  await expect(page.getByTestId('file-open-notice')).toHaveText('Waiting for "first.png" to finish opening.');

  await page.evaluate(() => (window as unknown as ProbedWindow).__openProbe.release());
  await expect(page.getByTestId('footer-dimensions')).toHaveText('Dimensions: 47 × 29 px');
  expect(await decodes(page)).toBe(2);
  // The later file won: the first one published nothing, and the page says so.
  await expect(page.getByTestId('file-open-notice')).toHaveText(
    '"first.png" was not opened because you chose another file while an image was still loading.'
  );
});
