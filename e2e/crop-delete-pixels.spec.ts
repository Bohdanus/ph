import { expect, type Page, test } from './fixtures/extended-test';
import { documentToCanvasOffset, drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * Delete Cropped Pixels in a real browser: the trim is real pixels, expanding the canvas does not
 * bring them back, and undo does. Everything is read from the workspace canvas's own pixels.
 */

const OPENING = { width: 800, height: 600 };
/** Dragged in document pixels; the committed frame is read back, so rounding cannot break a probe. */
const CROP = { from: { x: 200, y: 150 }, to: { x: 600, y: 450 } };
/** Well inside the crop, and well outside it, on the stroke and on the white background. */
const KEPT_INK = { x: 400, y: 300 };
const LOST_INK = { x: 100, y: 300 };
const LOST_PAPER = { x: 40, y: 40 };

type Point = { x: number; y: number };

/** The committed frame, from the visible canvas's backing pixels. */
const documentSize = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    const ratio = Number(canvas.getAttribute('data-hidpi-ratio') ?? 1);
    return { width: Math.round(canvas.width / ratio), height: Math.round(canvas.height / ratio) };
  });

/** What the document shows at a point: nothing, dark ink, or light paper. */
const pixelAt = (page: Page, point: Point) =>
  getWorkspaceCanvas(page).evaluate((node, { x, y }) => {
    const canvas = node as HTMLCanvasElement;
    const ratio = Number(canvas.getAttribute('data-hidpi-ratio') ?? 1);
    const copy = document.createElement('canvas');
    copy.width = copy.height = 1;
    const context = copy.getContext('2d', { willReadFrequently: true })!;
    context.drawImage(canvas, Math.round(x * ratio), Math.round(y * ratio), 1, 1, 0, 0, 1, 1);
    const [red = 0, green = 0, blue = 0, alpha = 0] = context.getImageData(0, 0, 1, 1).data;
    if (alpha === 0) return 'transparent';
    return Math.max(red, green, blue) < 128 ? 'ink' : 'paper';
  }, point);

const expectPixels = async (page: Page, kept: string, lostInk: string, lostPaper: string) => {
  await expect.poll(() => pixelAt(page, KEPT_INK), 'inside the crop').toBe(kept);
  await expect.poll(() => pixelAt(page, LOST_INK), 'the stroke outside the crop').toBe(lostInk);
  await expect.poll(() => pixelAt(page, LOST_PAPER), 'the background outside the crop').toBe(lostPaper);
};

async function dragOnDocument(page: Page, from: Point, to: Point) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The workspace canvas has no box');
  const start = documentToCanvasOffset(box, from.x, from.y, OPENING);
  const end = documentToCanvasOffset(box, to.x, to.y, OPENING);
  await drawLine(page, box, start.x, start.y, end.x, end.y, { steps: 10 });
}

test('a crop that deletes pixels stays deleted on a larger canvas, and undo restores it', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect.poll(() => documentSize(page)).toEqual(OPENING);

  await clickToolButton(page, 'draw');
  await dragOnDocument(page, { x: 50, y: 300 }, { x: 750, y: 300 });
  await expectPixels(page, 'ink', 'ink', 'paper');

  await clickToolButton(page, 'crop');
  const option = page.getByRole('checkbox', { name: 'Delete Cropped Pixels' });
  await expect(option).not.toBeChecked();
  await option.check();
  await dragOnDocument(page, CROP.from, CROP.to);
  await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  // The option keeps its key. A subsequent canvas Enter commits the crop.
  await option.focus();
  await page.keyboard.press('Enter');
  expect(await documentSize(page)).toEqual(OPENING);
  await page.getByTestId('workspace-container').focus();
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await documentSize(page)).width, 'the crop commits').toBeLessThan(OPENING.width);
  const cropped = await documentSize(page);

  await page.getByTestId('header-image-menu-button').click();
  await page.getByTestId('image-menu-canvas-size-button').click();
  await page.getByTestId('canvas-size-width-input').fill(String(OPENING.width));
  await page.getByTestId('canvas-size-height-input').fill(String(OPENING.height));
  await page.getByTestId('canvas-size-dialog-submit-button').click();
  await expect.poll(() => documentSize(page), 'the canvas is large again').toEqual(OPENING);
  // The centred canvas sits where the opening one did, so the same points name the same places.
  await expectPixels(page, 'ink', 'transparent', 'transparent');

  const undo = page.getByTestId('undo-button');
  await undo.click();
  await expect.poll(() => documentSize(page)).toEqual(cropped);
  await undo.click();
  await expect.poll(() => documentSize(page), 'one step undoes the crop and the deletion').toEqual(OPENING);
  await expectPixels(page, 'ink', 'ink', 'paper');
});
