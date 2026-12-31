/**
 * PEWORK-2045: the opt-in preview of multi-photo mode, in the real editor. Nothing stands in for the admission, the
 * memory budget or the census: only the build flag is set, in the one module that reads it.
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { fillSaveDialog, openSaveDialog, submitSaveDialogForDownload, type ExportFormat } from './export/helpers';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';

const SIZE = { width: 4000, height: 3000 };
const PNG: ExportFormat = { label: 'PNG', extension: '.png', verification: 'browser-pixels' };

async function switchPreviewOn(page: Page): Promise<void> {
  await page.route('**/src/contexts/multi-photo-preview.ts*', async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const body = source.replace('import.meta.env = {', 'import.meta.env = {"VITE_MULTI_PHOTO_PREVIEW": "true", ');
    if (body === source) throw new Error('The served preview module has no import.meta.env to set the flag in');
    await route.fulfill({ response, body });
  });
}

async function writeImage(testInfo: TestInfo, name: string, size: typeof SIZE, red: number): Promise<string> {
  const file = testInfo.outputPath(name);
  await mkdir(path.dirname(file), { recursive: true });
  const image = sharp({ create: { ...size, channels: 3, background: { r: red, g: 90, b: 40 } } });
  await (name.endsWith('.jpg') ? image.jpeg() : image.png()).toFile(file);
  return file;
}

async function openFile(page: Page, file: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooser).setFiles(file);
}

async function newImage(page: Page, size: typeof SIZE): Promise<void> {
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-new-button').click();
  await page.getByTestId('new-image-width-input').fill(String(size.width));
  await page.getByTestId('new-image-height-input').fill(String(size.height));
  await page.getByTestId('new-image-dialog-submit-button').click();
  await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
}

/** The size of the document on screen: the workspace canvas is its raster at the device's pixel ratio. */
const shownWidth = (page: Page) =>
  page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-testid="workspace-canvas"]');
    return canvas ? Math.round(canvas.width / window.devicePixelRatio) : 0;
  });

/** One brush stroke across the middle of what is shown; History must take it. */
async function paint(page: Page): Promise<void> {
  await page.keyboard.press('b');
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await expect(getUndoButton(page)).toBeEnabled({ timeout: 30_000 });
}

test.describe('the multi-photo preview', () => {
  // Retina: the canvases on screen are four times the photo's pixels, the case the budget has to cover.
  test.use({ deviceScaleFactor: 2 });
  test.setTimeout(180_000);

  test('New and Open add tabs for two 12 megapixel photos, and each can be saved', async ({ page }, testInfo) => {
    await switchPreviewOn(page);
    await page.goto('/');
    const tabs = page.getByRole('tab');

    // A JPEG as the first photo: with the budget installed it must open as it does without it.
    await openFile(page, await writeImage(testInfo, 'first.jpg', SIZE, 200));
    await expect.poll(() => shownWidth(page), { timeout: 30_000 }).toBe(SIZE.width);

    await newImage(page, SIZE);
    await expect(tabs).toHaveCount(2, { timeout: 30_000 });
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');

    await tabs.nth(0).click();
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
    await expect(tabs.nth(0)).toHaveAccessibleName(/first\.jpg/);

    await openSaveDialog(page);
    await fillSaveDialog(page, 'saved-first', PNG.label);
    const download = await submitSaveDialogForDownload(page, PNG);
    expect((await sharp((await download.path())!).metadata()).width).toBe(SIZE.width);

    // A third photo cannot be counted yet: it is refused, and both stay.
    await openFile(page, await writeImage(testInfo, 'third.png', { width: 640, height: 480 }, 10));
    await expect(page.getByText(/Cannot open "third\.png"/)).toBeVisible({ timeout: 30_000 });
    await expect(tabs).toHaveCount(2);
  });

  test('painting, a filter and copy and paste still work with both photos open', async ({ page }, testInfo) => {
    await switchPreviewOn(page);
    await page.goto('/');
    const tabs = page.getByRole('tab');
    await openFile(page, await writeImage(testInfo, 'first.jpg', SIZE, 200));
    await expect.poll(() => shownWidth(page), { timeout: 30_000 }).toBe(SIZE.width);
    await newImage(page, SIZE);
    await expect(tabs).toHaveCount(2, { timeout: 30_000 });

    await paint(page);
    await getUndoButton(page).click();
    await expect(getRedoButton(page)).toBeEnabled({ timeout: 30_000 });

    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-blur-button').click();
    await page.getByTestId('filter-menu-gaussian-blur-button').click();
    await page.getByTestId('filter-dialog-ok').click();
    await expect(page.getByTestId('filter-dialog')).toHaveCount(0, { timeout: 60_000 });

    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');
    await page.keyboard.press('ControlOrMeta+v');
    await expect(page.getByTestId('layer-row')).toHaveCount(2, { timeout: 30_000 });

    await tabs.nth(0).click();
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
    await paint(page);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('File > Open adds a 12 megapixel PNG beside the open photo', async ({ page }, testInfo) => {
    await switchPreviewOn(page);
    await page.goto('/');
    await openFile(page, await writeImage(testInfo, 'first.jpg', SIZE, 200));
    await expect.poll(() => shownWidth(page), { timeout: 30_000 }).toBe(SIZE.width);

    await openFile(page, await writeImage(testInfo, 'second.png', SIZE, 20));

    await expect(page.getByRole('tab')).toHaveCount(2, { timeout: 60_000 });
    await expect(page.getByRole('tab').nth(1)).toHaveAccessibleName(/second\.png/);
  });
});
