/**
 * PEWORK-2045: the opt-in preview of multi-photo mode, in the real editor. Nothing stands in for the admission, the
 * memory budget or the census: only the build flag is set, in the one module that reads it.
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { fillSaveDialog, openSaveDialog, submitSaveDialogForDownload, type ExportFormat } from './export/helpers';
import { drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { MULTI_PHOTO_PREVIEW_TEST_TIMEOUT_MS } from './helpers/timeouts';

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

/** Opens the editor in the preview and acknowledges its warning, which must be on screen before any work. */
async function openPreview(page: Page): Promise<void> {
  await switchPreviewOn(page);
  await page.goto('/');
  const notice = page.getByTestId('multi-photo-preview-notice');
  await expect(notice).toContainText('a photo that is not on screen has no recovery copy');
  await page.getByTestId('multi-photo-preview-notice-dismiss').click();
  await expect(notice).toHaveCount(0);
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

/** A place in a document, as fractions of its width and height. */
type Spot = readonly [number, number];

/** Where the journeys paint: nothing lines up, so a stroke on the wrong photo or turned around cannot pass. */
const ON_FIRST: Spot = [0.3, 0.3];
const ON_SECOND: Spot = [0.65, 0.6];
const ON_SECOND_AGAIN: Spot = [0.6, 0.35];

/** Black brush ink: every channel dark. The photos' own backgrounds are not. */
const isInk = (r: number, g: number, b: number) => r < 60 && g < 60 && b < 60;

/** Whether the document on screen has ink within 1% of its height above or below the spot. */
const inkShown = (page: Page, [x, y]: Spot) =>
  page.evaluate(
    ([fx, fy, dark]) => {
      const canvas = document.querySelector<HTMLCanvasElement>('canvas[data-testid="workspace-canvas"]')!;
      const height = Math.round(canvas.height * 0.02);
      const probe = document.createElement('canvas');
      probe.width = 1;
      probe.height = height;
      const context = probe.getContext('2d', { willReadFrequently: true })!;
      context.drawImage(
        canvas,
        Math.round(canvas.width * fx),
        Math.round(canvas.height * fy - height / 2),
        1,
        height,
        0,
        0,
        1,
        height
      );
      const { data } = context.getImageData(0, 0, 1, height);
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 255 && data[i] < dark && data[i + 1] < dark && data[i + 2] < dark) return true;
      }
      return false;
    },
    [x, y, 60]
  );

/** Waits until exactly the listed spots of the document on screen carry ink, among all the spots painted anywhere. */
async function expectInk(page: Page, painted: readonly Spot[]): Promise<void> {
  const spots = [ON_FIRST, ON_SECOND, ON_SECOND_AGAIN];
  await expect
    .poll(() => Promise.all(spots.map((spot) => inkShown(page, spot))), { timeout: 30_000 })
    .toEqual(spots.map((spot) => painted.includes(spot)));
}

/** One horizontal brush stroke through the spot. */
async function paint(page: Page, [x, y]: Spot): Promise<void> {
  await page.keyboard.press('b');
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  const at = SIZE.height * y;
  await drawLineFromDocument(page, box, SIZE.width * (x - 0.06), at, SIZE.width * (x + 0.06), at, {}, SIZE);
  await expect.poll(() => inkShown(page, [x, y]), { timeout: 30_000 }).toBe(true);
  await expect(getUndoButton(page)).toBeEnabled({ timeout: 30_000 });
}

/** Saves the photo on screen as PNG and reads the file back. */
async function exported(page: Page, name: string) {
  await openSaveDialog(page);
  await fillSaveDialog(page, name, PNG.label);
  const download = await submitSaveDialogForDownload(page, PNG);
  const { data, info } = await sharp((await download.path())!)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const colour = (x: number, y: number) => {
    const at = (Math.round(y) * info.width + Math.round(x)) * info.channels;
    return [data[at], data[at + 1], data[at + 2]] as const;
  };
  return {
    width: info.width,
    height: info.height,
    /** The colour at a corner nothing is painted near. */
    background: colour(info.width - 10, info.height - 10),
    ink: ([x, y]: Spot) => {
      const half = Math.round(info.height * 0.01);
      for (let dy = -half; dy <= half; dy += 1) {
        if (isInk(...colour(info.width * x, info.height * y + dy))) return true;
      }
      return false;
    },
  };
}

/** The History position of the stored recovery copy, or -1 while none is stored. */
const autosavedHistoryIndex = (page: Page) =>
  page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<number>((resolve, reject) => {
        const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
        request.onsuccess = () => resolve(request.result?.metadata.historyIndex ?? -1);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });

/**
 * Keeps a write transaction open on the recovery store until released, so the app's own autosave stays queued behind it,
 * still running.
 */
const holdRecoveryWrites = (page: Page) =>
  page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = db.transaction('documents', 'readwrite');
    let held = true;
    const keep = () => {
      if (held) transaction.objectStore('documents').count().onsuccess = keep;
    };
    keep();
    transaction.oncomplete = () => db.close();
    (window as unknown as { releaseRecoveryWrites: () => void }).releaseRecoveryWrites = () => {
      held = false;
    };
  });

const releaseRecoveryWrites = (page: Page) =>
  page.evaluate(() => (window as unknown as { releaseRecoveryWrites: () => void }).releaseRecoveryWrites());

const autosaveRunning = (page: Page) =>
  page.evaluate(async () => {
    const url = '/src/contexts/autosave-activity.ts';
    return ((await import(/* @vite-ignore */ url)) as { isAutosaveRunning: () => boolean }).isAutosaveRunning();
  });

async function switchTo(page: Page, index: number): Promise<void> {
  const tab = page.getByRole('tab').nth(index);
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
}

test.describe('the multi-photo preview', () => {
  // One test at a time, in one worker: each holds two 12 MP photos on 8000x6000 canvases, and two such browsers at
  // once exceed the 8 GiB cap on CI (PEWORK-2100). 'default', not 'serial': a failure does not skip the others.
  test.describe.configure({ mode: 'default' });
  // Retina: the canvases on screen are four times the photo's pixels, the case the budget has to cover.
  test.use({ deviceScaleFactor: 2 });
  test.setTimeout(MULTI_PHOTO_PREVIEW_TEST_TIMEOUT_MS);

  test('a photo and a new image each keep their own paint, History and saved pixels', async ({ page }, testInfo) => {
    await openPreview(page);
    const tabs = page.getByRole('tab');

    // A JPEG as the first photo: with the budget installed it must open as it does without it.
    await openFile(page, await writeImage(testInfo, 'first.jpg', SIZE, 200));
    await expect.poll(() => shownWidth(page), { timeout: 30_000 }).toBe(SIZE.width);
    await paint(page, ON_FIRST);

    // New is also refused while an autosave is encoding or writing, with the dialog left open, and the stroke's starts
    // a second after it. The stored copy says it has finished.
    await expect.poll(() => autosavedHistoryIndex(page), { timeout: 30_000 }).toBe(1);
    // The memory of a photo is counted only with the Move or Draw tool selected: with the Brush, New says what to do
    // and changes nothing.
    await newImage(page, SIZE);
    await expect(page.getByRole('status').filter({ hasText: 'Select the Move tool and try again.' })).toBeVisible();
    await expect(tabs).toHaveCount(0);
    await expectInk(page, [ON_FIRST]);

    await page.keyboard.press('v');
    await newImage(page, SIZE);
    await expect(tabs).toHaveCount(2, { timeout: 30_000 });
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expectInk(page, []);
    await paint(page, ON_SECOND);
    await paint(page, ON_SECOND_AGAIN);
    await getUndoButton(page).click();
    await expectInk(page, [ON_SECOND]);

    await switchTo(page, 0);
    await expectInk(page, [ON_FIRST]);
    await expect(getRedoButton(page)).toBeDisabled();
    await expect(tabs.nth(0)).toHaveAccessibleName(/first\.jpg.*unsaved changes/);
    await getUndoButton(page).click();
    await expectInk(page, []);
    await getRedoButton(page).click();
    await expectInk(page, [ON_FIRST]);

    // The other photo's History stood where it was left.
    await switchTo(page, 1);
    await expectInk(page, [ON_SECOND]);
    await getRedoButton(page).click();
    await expectInk(page, [ON_SECOND, ON_SECOND_AGAIN]);
    await expect(tabs.nth(1)).toHaveAccessibleName(/unsaved changes/);

    // A third photo cannot be counted yet: it is refused, and both stay as they are.
    await page.keyboard.press('v');
    await openFile(page, await writeImage(testInfo, 'third.png', { width: 640, height: 480 }, 10));
    await expect(page.getByText(/Cannot open "third\.png"/)).toBeVisible({ timeout: 30_000 });
    await expect(tabs).toHaveCount(2);
    await expectInk(page, [ON_SECOND, ON_SECOND_AGAIN]);

    const second = await exported(page, 'saved-second');
    expect([second.width, second.height]).toEqual([SIZE.width, SIZE.height]);
    expect(second.background).toEqual([255, 255, 255]);
    expect([ON_FIRST, ON_SECOND, ON_SECOND_AGAIN].map(second.ink)).toEqual([false, true, true]);

    await switchTo(page, 0);
    await expectInk(page, [ON_FIRST]);
    const first = await exported(page, 'saved-first');
    expect([first.width, first.height]).toEqual([SIZE.width, SIZE.height]);
    // JPEG in, so its own red background is near its source colour, not exactly it.
    expect(Math.abs(first.background[0] - 200)).toBeLessThan(6);
    expect([ON_FIRST, ON_SECOND, ON_SECOND_AGAIN].map(first.ink)).toEqual([true, false, false]);
  });

  test('a filter and copy and paste on one photo leave the other alone', async ({ page }, testInfo) => {
    await openPreview(page);
    const tabs = page.getByRole('tab');
    await openFile(page, await writeImage(testInfo, 'first.jpg', SIZE, 200));
    await expect.poll(() => shownWidth(page), { timeout: 30_000 }).toBe(SIZE.width);
    await newImage(page, SIZE);
    await expect(tabs).toHaveCount(2, { timeout: 30_000 });

    await paint(page, ON_SECOND);
    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-blur-button').click();
    await page.getByTestId('filter-menu-gaussian-blur-button').click();
    await page.getByTestId('filter-dialog-ok').click();
    await expect(page.getByTestId('filter-dialog')).toHaveCount(0, { timeout: 60_000 });

    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');
    await page.keyboard.press('ControlOrMeta+v');
    // The background, the stroke's own layer and the pasted one.
    await expect(page.getByTestId('layer-row')).toHaveCount(3, { timeout: 30_000 });

    await switchTo(page, 0);
    await expectInk(page, []);
    await expect(page.getByTestId('layer-row')).toHaveCount(1);
    await expect(getUndoButton(page)).toBeDisabled();
    await paint(page, ON_FIRST);
    await expectInk(page, [ON_FIRST]);
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('File > Open adds a 12 megapixel PNG beside the open photo, pixel for pixel', async ({ page }, testInfo) => {
    await openPreview(page);
    await openFile(page, await writeImage(testInfo, 'first.jpg', SIZE, 200));
    await expect.poll(() => shownWidth(page), { timeout: 30_000 }).toBe(SIZE.width);

    await openFile(page, await writeImage(testInfo, 'second.png', SIZE, 20));

    await expect(page.getByRole('tab')).toHaveCount(2, { timeout: 60_000 });
    await expect(page.getByRole('tab').nth(1)).toHaveAccessibleName(/second\.png/);
    await paint(page, ON_SECOND);
    const second = await exported(page, 'saved-second');
    expect(second.background).toEqual([20, 90, 40]);
    expect([ON_FIRST, ON_SECOND].map(second.ink)).toEqual([false, true]);

    await switchTo(page, 0);
    await expectInk(page, []);
    await expect(getUndoButton(page)).toBeDisabled();
  });

  test('New pressed while a recovery copy is being saved keeps the dialog, and works once it is saved', async ({
    page,
  }) => {
    await openPreview(page);
    const tabs = page.getByRole('tab');
    const first = { width: 640, height: 480 };
    await holdRecoveryWrites(page);
    // With nothing open this is the ordinary New, and its unsaved image is what the autosave then writes.
    await newImage(page, first);
    await page.keyboard.press('v');
    await expect.poll(() => autosaveRunning(page), { timeout: 30_000 }).toBe(true);

    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-new-button').click();
    await page.getByTestId('new-image-width-input').fill('320');
    await page.getByTestId('new-image-height-input').fill('200');
    await page.getByTestId('new-image-background-color-input').fill('#00ff00');
    await page.getByTestId('new-image-dialog-submit-button').click();

    const dialog = page.getByTestId('new-image-dialog');
    await expect(dialog.getByRole('alert')).toHaveText(
      'Cannot create a new image yet: a recovery copy is being saved. Try again in a moment.'
    );
    await expect(page.getByTestId('new-image-width-input')).toHaveValue('320');
    await expect(page.getByTestId('new-image-height-input')).toHaveValue('200');
    await expect(page.getByTestId('new-image-background-color-input')).toHaveValue('#00ff00');
    await expect(tabs).toHaveCount(0);
    expect(await shownWidth(page)).toBe(first.width);

    await releaseRecoveryWrites(page);
    await expect.poll(() => autosaveRunning(page), { timeout: 30_000 }).toBe(false);
    await expect(dialog).toBeVisible();
    await expect(tabs).toHaveCount(0);

    await page.getByTestId('new-image-dialog-submit-button').click();
    await expect(dialog).toHaveCount(0);
    await expect(tabs).toHaveCount(2, { timeout: 30_000 });
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => shownWidth(page), { timeout: 30_000 }).toBe(320);
  });
});
