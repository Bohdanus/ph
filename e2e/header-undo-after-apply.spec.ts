import path from 'node:path';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import {
  getWorkspaceCanvas,
  loadImageData,
  readWorkspaceDocumentSize,
  type ImageDataResult,
} from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';

/**
 * PEWORK-260: the header's Undo and Redo buttons, clicked right after an Apply.
 *
 * The defect: with Curves open, its options panel (a 128px plot in a 50px bar) was centred on the
 * bar and spilled up over the menu bar. It hid File and Image, and a click on the header's Undo
 * went to the panel's box, so nothing was undone while `Ctrl+Z` worked. Every click here is a real
 * pointer click on the header, never a key, and each undo and redo is checked by exact pixels and
 * by the History panel's current row.
 */

/** 64x64: columns 0-31 are rgb(255, 0, 0), columns 32-63 rgb(0, 0, 255); see `fixtures/README.md`. */
const SPLIT_PNG = { file: 'fixtures/split-half-red-blue.png', size: { width: 64, height: 64 } };
/** A photo: Curves needs midtones to change, and the split PNG has only 0 and 255. */
const PHOTO = { file: 'fixtures/landscape-photo.jpg', size: { width: 960, height: 640 } };
type Fixture = typeof SPLIT_PNG;

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
/** The History row marked as the current state. */
const currentHistoryRow = (page: Page) => historyRows(page).filter({ has: page.getByTitle('Current state') });

async function openFixture(page: Page, testInfo: TestInfo, fixture: Fixture) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const fileChooserPromise = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles(path.join(testInfo.config.rootDir, fixture.file));
  await expect.poll(() => readWorkspaceDocumentSize(page, 'fixture open')).toEqual(fixture.size);
}

/** The flattened document pixels, read from the workspace canvas's backing store at document resolution. */
async function readDocumentRaster(page: Page): Promise<ImageDataResult> {
  const { width, height } = await readWorkspaceDocumentSize(page, 'readDocumentRaster');
  const { dataUrl, ratio } = await getWorkspaceCanvas(page).evaluate((node) => ({
    dataUrl: (node as HTMLCanvasElement).toDataURL('image/png'),
    ratio: window.devicePixelRatio,
  }));
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('The workspace canvas did not return a base64 PNG');
  const backing = await loadImageData(Buffer.from(match[1]!, 'base64'));
  if (!Number.isInteger(ratio) || backing.width !== width * ratio || backing.height !== height * ratio) {
    throw new Error(`Backing store ${backing.width}x${backing.height} is not ${width}x${height} at ${ratio}x`);
  }
  if (ratio === 1) return backing;
  const data = new Uint8ClampedArray(width * height * 4);
  const offset = Math.floor(ratio / 2);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = ((y * ratio + offset) * backing.width + x * ratio + offset) * 4;
      data.set(backing.data.subarray(from, from + 4), (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

const sameRaster = (a: ImageDataResult, b: ImageDataResult) =>
  a.width === b.width && a.height === b.height && Buffer.compare(Buffer.from(a.data), Buffer.from(b.data)) === 0;

async function expectRaster(page: Page, expected: ImageDataResult, message: string) {
  await expect.poll(async () => sameRaster(await readDocumentRaster(page), expected), { message }).toBe(true);
}

/** Waits until the pixels differ from `previous` and have stopped changing, and returns them. */
async function changedRaster(page: Page, previous: ImageDataResult, message: string): Promise<ImageDataResult> {
  let last: ImageDataResult | null = null;
  await expect
    .poll(
      async () => {
        const current = await readDocumentRaster(page);
        const settled = last !== null && sameRaster(current, last) && !sameRaster(current, previous);
        last = current;
        return settled;
      },
      { message, intervals: [250, 500] }
    )
    .toBe(true);
  return last!;
}

/**
 * After an Apply that added `label` to History: the header's Undo restores `original` and moves the
 * current row back one, Redo restores `edited` and moves it forward again. Then once more, to show
 * the buttons keep working after a replay.
 */
async function expectHeaderUndoRedo(page: Page, original: ImageDataResult, edited: ImageDataResult, label: RegExp) {
  const count = await historyRows(page).count();
  await expect(currentHistoryRow(page)).toContainText(label);
  for (let round = 0; round < 2; round += 1) {
    await expect(getUndoButton(page)).toBeEnabled();
    await getUndoButton(page).click();
    await expectRaster(page, original, `header Undo restores the pixels (round ${round + 1})`);
    await expect(currentHistoryRow(page), 'Undo moves the current row off the Apply').not.toContainText(label);
    await expect(historyRows(page), 'Undo removes no row').toHaveCount(count);

    await expect(getRedoButton(page)).toBeEnabled();
    await getRedoButton(page).click();
    await expectRaster(page, edited, `header Redo re-applies (round ${round + 1})`);
    await expect(currentHistoryRow(page)).toContainText(label);
    await expect(getRedoButton(page)).toBeDisabled();
  }
}

test.describe('Header Undo and Redo right after an Apply', () => {
  test('Curves: the panel leaves the menu bar clear, and the header buttons undo and redo', async ({
    page,
  }, testInfo) => {
    await openFixture(page, testInfo, PHOTO);
    const original = await readDocumentRaster(page);

    await page.getByTestId('header-image-menu-button').click();
    await page.getByTestId('image-menu-adjustments-button').click();
    await page.getByTestId('image-menu-adjustments-curves-button').click();
    const panel = page.getByTestId('curves-panel');
    const editor = page.getByTestId('curve-editor');
    await expect(editor).toBeVisible();

    // The panel stays below the menu bar, whatever its height.
    const header = await page.getByTestId('header-file-menu-button').boundingBox();
    const undoBox = await getUndoButton(page).boundingBox();
    const panelBox = await panel.boundingBox();
    if (!header || !undoBox || !panelBox) throw new Error('missing box');
    expect(panelBox.y, 'the Curves panel starts below the menu bar').toBeGreaterThanOrEqual(
      Math.max(header.y + header.height, undoBox.y + undoBox.height)
    );

    // A click on empty plot space adds a knot there: input 50% to output 70%, a midtone lift.
    const plot = await editor.boundingBox();
    if (!plot) throw new Error('The curve editor has no box');
    await page.mouse.click(plot.x + plot.width * 0.5, plot.y + plot.height * 0.3);
    await expect(page.getByTestId('curve-knot')).toHaveCount(3);
    await page.getByTestId('curves-apply').click();
    const edited = await changedRaster(page, original, 'Curves Apply changes the pixels');

    // The panel is still open: the header buttons and menus must still take the clicks.
    await expect(editor).toBeVisible();
    await expectHeaderUndoRedo(page, original, edited, /curves/i);

    // The menus it used to cover open and work with Curves still open.
    await page.getByTestId('header-image-menu-button').click();
    await expect(page.getByTestId('image-menu-adjustments-button')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('Curves: a release away from the press sets the knot that Apply bakes', async ({ page }, testInfo) => {
    await openFixture(page, testInfo, SPLIT_PNG);
    const original = await readDocumentRaster(page);
    await page.getByTestId('header-image-menu-button').click();
    await page.getByTestId('image-menu-adjustments-button').click();
    await page.getByTestId('image-menu-adjustments-curves-button').click();
    const plot = await page.getByTestId('curve-editor').boundingBox();
    if (!plot) throw new Error('The curve editor has no box');

    // Pressed on the white end knot and released 40% lower. Playwright's mouse would report a move first, so the two
    // events are sent to the browser directly.
    const cdp = await page.context().newCDPSession(page);
    const mouse = (type: 'mousePressed' | 'mouseReleased', fromTop: number) =>
      cdp.send('Input.dispatchMouseEvent', {
        type,
        x: plot.x + plot.width * 0.99,
        y: plot.y + plot.height * fromTop,
        button: 'left',
        buttons: type === 'mousePressed' ? 1 : 0,
        clickCount: 1,
      });
    await mouse('mousePressed', 0.01);
    await mouse('mouseReleased', 0.4);

    const white = page.getByTestId('curve-knot').last();
    await expect(white).not.toHaveAttribute('aria-valuenow', '255');
    const output = Number(await white.getAttribute('aria-valuenow'));
    expect(Math.abs(output - 0.6 * 255)).toBeLessThan(4);

    await page.getByTestId('curves-apply').click();
    const edited = await changedRaster(page, original, 'Curves Apply changes the pixels');
    // The first pixel is pure red: full channel goes to the released output, empty ones stay.
    expect([...edited.data.subarray(0, 4)]).toEqual([output, 0, 0, 255]);
    await expectHeaderUndoRedo(page, original, edited, /curves/i);
  });

  test('Curves: below 1024px the panel stays in the bar, which scrolls instead', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 900, height: 800 });
    await openFixture(page, testInfo, SPLIT_PNG);
    await page.getByTestId('header-image-menu-button').click();
    await page.getByTestId('image-menu-adjustments-button').click();
    await page.getByTestId('image-menu-adjustments-curves-button').click();
    const panel = page.getByTestId('curves-panel');
    await expect(page.getByTestId('curve-editor')).toBeAttached();
    await expect.poll(() => panel.evaluate((node) => getComputedStyle(node).position)).toBe('static');
  });

  test('Filter Gallery: the header buttons undo and redo its Apply', async ({ page }, testInfo) => {
    await openFixture(page, testInfo, SPLIT_PNG);
    const original = await readDocumentRaster(page);

    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-filter-gallery-button').click();
    await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await page.getByTestId('filter-gallery-apply').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
    const edited = await changedRaster(page, original, 'Filter Gallery Apply changes the pixels');
    // Invert is exact: red becomes cyan, blue becomes yellow.
    expect([...edited.data.subarray(0, 4)]).toEqual([0, 255, 255, 255]);

    await expectHeaderUndoRedo(page, original, edited, /filter/i);
  });
});
