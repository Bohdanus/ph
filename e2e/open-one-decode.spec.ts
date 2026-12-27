import sharp from 'sharp';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { acceptDiscardPromptIfPresent } from './helpers/discard-prompt';

/**
 * PEWORK-1504, PEWORK-1642: File > Open and drop never decode two files at once, and the first command to take the
 * custody wins: a later one is refused with nothing changed. The page holds the first file's `createImageBitmap`, the step
 * that publishes a decoded image, and counts the PNG blob URLs the loader makes: one per file it has started to decode.
 */
type Probe = { decodes: number; release: () => void };
type ProbedWindow = Window & { __openProbe: Probe };

const HELD_WIDTH = 61;

const png = (width: number, height: number, color: string) =>
  sharp({ create: { width, height, channels: 3, background: color } })
    .png()
    .toBuffer();

const decodes = (page: Page) => page.evaluate(() => (window as unknown as ProbedWindow).__openProbe.decodes);

/** `answerPrompt` is false for a drop that must be refused before it asks anything: a prompt would then be a failure. */
async function drop(page: Page, name: string, bytes: Buffer, answerPrompt = true) {
  const dataTransfer = await page.evaluateHandle(
    ({ fileName, data }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(data)], fileName, { type: 'image/png' }));
      return transfer;
    },
    { fileName: name, data: [...bytes] }
  );
  await page.getByTestId('workspace-container').dispatchEvent('drop', { dataTransfer });
  if (answerPrompt) await acceptDiscardPromptIfPresent(page);
}

test('a drop made while an opened file is still materialising is refused, and the opened file wins', async ({
  page,
}) => {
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

  await drop(page, 'second.png', await png(47, 29, '#0000ff'), false);
  // Read after the drop's handler has run as far as it can without the lane.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      })
  );
  expect(await decodes(page)).toBe(1);
  await expect(page.getByTestId('file-open-notice')).toHaveText(
    '"first.png" is still being opened. Try again once it has finished.'
  );

  await page.evaluate(() => (window as unknown as ProbedWindow).__openProbe.release());
  // The first file won: it is published whole, nothing was decoded for the refused one, and the notice is gone.
  await expect(page.getByTestId('footer-dimensions')).toHaveText(`Dimensions: ${HELD_WIDTH} × 33 px`);
  expect(await decodes(page)).toBe(1);
  await expect(page.getByTestId('file-open-notice')).toHaveCount(0);

  // Once it has opened, the same drop made again is accepted.
  await drop(page, 'second.png', await png(47, 29, '#0000ff'));
  await expect(page.getByTestId('footer-dimensions')).toHaveText('Dimensions: 47 × 29 px');
  expect(await decodes(page)).toBe(2);
});
