/**
 * Colors slider then "Merge all", judged by real browser pixels (PEWORK-595).
 *
 * The panel publishes a slider value one animation frame late, so a click in the same task as the input finds the
 * value still queued. jsdom applies no canvas filters, so only a browser can show that the merged raster carries it.
 */
import { writeFile } from 'node:fs/promises';
import { writePsdBuffer } from 'ag-psd';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { getWorkspaceCanvas, loadImageData } from './helpers/canvas-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

const SIZE = 64;
const LEFT = [23, 167, 71] as const;
const RIGHT = [179, 61, 137] as const;
const RIGHT_LAYER = 'right half';

/** Two layers, one flat colour each, side by side. */
async function writeTwoLayerPsd(testInfo: TestInfo): Promise<string> {
  const layer = (name: string, left: number, [red, green, blue]: readonly [number, number, number]) => {
    const width = SIZE / 2;
    const data = new Uint8ClampedArray(width * SIZE * 4);
    for (let offset = 0; offset < data.length; offset += 4) data.set([red, green, blue, 255], offset);
    return { name, left, top: 0, right: left + width, bottom: SIZE, imageData: { width, height: SIZE, data } };
  };
  const file = testInfo.outputPath('two-layers.psd');
  const children = [layer('left half', 0, LEFT), layer(RIGHT_LAYER, SIZE / 2, RIGHT)];
  await writeFile(file, writePsdBuffer({ width: SIZE, height: SIZE, children }));
  return file;
}

/** The workspace canvas backing store as RGBA bytes. */
async function canvasPixels(page: Page): Promise<Buffer> {
  const dataUrl = await getWorkspaceCanvas(page).evaluate((canvas) => (canvas as HTMLCanvasElement).toDataURL());
  const { data } = await loadImageData(Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
  return Buffer.from(data);
}

function everyPixel(data: Buffer, matches: (rgba: number[], x: number) => boolean): boolean {
  if (data.length !== SIZE * SIZE * 4) return false;
  for (let pixel = 0; pixel < SIZE * SIZE; pixel += 1) {
    if (!matches([...data.subarray(pixel * 4, pixel * 4 + 4)], pixel % SIZE)) return false;
  }
  return true;
}

const isFlat = (rgba: number[], colour: readonly number[]) =>
  [...colour, 255].every((value, channel) => rgba[channel] === value);

const isUnadjusted = (data: Buffer) => everyPixel(data, (rgba, x) => isFlat(rgba, x < SIZE / 2 ? LEFT : RIGHT));

/** Grayscale 100 on the right layer only: its half is neutral, the other half keeps its own colour. */
const isAdjusted = (data: Buffer) =>
  everyPixel(data, ([red, green, blue, alpha], x) =>
    x < SIZE / 2 ? isFlat([red, green, blue, alpha], LEFT) : red === green && green === blue && alpha === 255
  );

async function expectCanvas(page: Page, matches: (data: Buffer) => boolean, message: string): Promise<void> {
  await expect.poll(async () => matches(await canvasPixels(page)), { message }).toBe(true);
}

/** Opens the fixture with the right layer active and the Colors panel showing. */
async function openColorsOnDocument(page: Page, file: string): Promise<void> {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooser).setFiles(file);
  await expectCanvas(page, isUnadjusted, 'the opened document shows its two flat colours');
  await page.getByTestId('layer-name').getByText(RIGHT_LAYER).click();
  await page.getByTestId('header-image-menu-button').click();
  await page.getByTestId('image-menu-adjustments-button').click();
  await page.getByTestId('image-menu-adjustments-desaturate-button').click();
  await expect(page.locator('#grayscale-slider')).toHaveValue('0');
}

test.describe('Colors slider then Merge all', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test('a value still queued for its frame is merged, and undo and redo keep it', async ({ page }, testInfo) => {
    const file = await writeTwoLayerPsd(testInfo);
    const slider = page.locator('#grayscale-slider');
    const reset = page.getByTestId('undo-button-reset');
    const mergeAll = page.getByRole('button', { name: 'Merge all' });
    const rows = page.getByTestId('layer-row');

    // Control: the frame publishes the value before the click.
    await openColorsOnDocument(page, file);
    await slider.fill('100');
    await expect(reset, 'the frame has published the preview').toBeEnabled();
    await mergeAll.click();
    await expect(rows).toHaveCount(1);
    await expectCanvas(page, isAdjusted, 'control: the merged document is adjusted');
    const control = await canvasPixels(page);
    expect(isUnadjusted(control)).toBe(false);

    // The slider value is persisted as a tool setting; drop it so the second run starts from 0 again.
    await page.evaluate(() => localStorage.clear());
    await openColorsOnDocument(page, file);

    // Input and click in one task, so no animation frame can run between them.
    const [sliderHandle, resetHandle, mergeHandle] = await Promise.all(
      [slider, reset, mergeAll].map((locator) => locator.elementHandle())
    );
    const publishedBeforeClick = await page.evaluate(
      ([input, resetButton, mergeButton]) => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setValue.call(input, '100');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
        const published = !(resetButton as HTMLButtonElement).disabled;
        (mergeButton as HTMLButtonElement).click();
        return published;
      },
      [sliderHandle, resetHandle, mergeHandle]
    );
    expect(publishedBeforeClick, 'the value was still queued when Merge all was clicked').toBe(false);

    await expect(rows).toHaveCount(1);
    const isControl = (data: Buffer) => data.equals(control);
    await expectCanvas(page, isControl, 'the queued value is in the merge, byte for byte as in the control');

    // One Undo removes the merge only: two layers again, still adjusted.
    await getUndoButton(page).click();
    await expect(rows).toHaveCount(2);
    await expectCanvas(page, isControl, 'undoing the merge keeps the adjustment');
    await getRedoButton(page).click();
    await expect(rows).toHaveCount(1);
    await expectCanvas(page, isControl, 'redo restores the merged pixels');

    // The pixels above match on both sides of the merge, so also cross the adjustment's own entry.
    await getUndoButton(page).click();
    await expect(rows).toHaveCount(2);
    await getUndoButton(page).click();
    await expectCanvas(page, isUnadjusted, 'the second undo removes the adjustment');
    await getRedoButton(page).click();
    await expectCanvas(page, isControl, 'redo applies the adjustment again');
    await getRedoButton(page).click();
    await expect(rows).toHaveCount(1);
    await expectCanvas(page, isControl, 'redo merges again');
    await expect(getRedoButton(page)).toBeDisabled();
  });
});
