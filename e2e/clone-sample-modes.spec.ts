import { expect, type Page, test } from './fixtures/extended-test';
import { documentToCanvasOffset, drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { sampleDocumentPoint } from './helpers/document-sampling';
import { historyRows } from './helpers/filter-gallery-layers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected, withBarMore } from './helpers/toolbar-helpers';

/**
 * PEWORK-1302, the Clone Stamp's Sample menu, on real canvas pixels. The seeded 800x600 white
 * document gets a red mark on one layer, an empty layer over it, and a green mark over the same
 * place on a layer above. Cloning that place onto the empty layer shows what was sampled.
 */

const SOURCE = { x: 200, y: 300 };
const TARGET = { x: 500, y: 300 };

type Colour = 'red' | 'green' | 'white';

const colourAt = async (page: Page, point: { x: number; y: number }): Promise<Colour | 'other'> => {
  const pixel = await sampleDocumentPoint(page, point.x, point.y);
  if (!pixel) return 'other';
  const { red, green, blue } = pixel;
  if (red > 170 && green < 40 && blue < 40) return 'red';
  if (red < 40 && green > 170 && blue < 40) return 'green';
  if (Math.min(red, green, blue) > 240) return 'white';
  return 'other';
};

const expectTarget = async (page: Page, colour: Colour, step: string) => {
  await expect.poll(() => colourAt(page, TARGET), { message: step }).toBe(colour);
};

const atDocument = async (page: Page, point: { x: number; y: number }) => {
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  const at = documentToCanvasOffset(box, point.x, point.y);
  return { x: box.x + at.x, y: box.y + at.y };
};

/** A wide horizontal mark through the source point, on a layer of its own. */
const drawMark = async (page: Page, colour: string) => {
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, colour, true);
  await page.getByRole('slider', { name: /^Size/ }).fill('60');
  await page.getByRole('slider', { name: /^Opacity/ }).fill('1');
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await drawLineFromDocument(page, box, SOURCE.x - 50, SOURCE.y, SOURCE.x + 50, SOURCE.y, { steps: 8 });
};

test.describe('Clone Stamp Sample', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test('copies what the chosen layers show onto the active layer, and replays the same', async ({ page }) => {
    await page.goto('/');
    const rows = page.getByTitle('Drag to reorder');
    await expect(rows.filter({ hasText: 'Blank 1' })).toBeVisible();

    await drawMark(page, '#cc0000');
    await expect(rows).toHaveCount(2);
    await page.getByTestId('layers-new-layer-button').click();
    await expect(rows).toHaveCount(3);
    await drawMark(page, '#00cc00');
    await expect(rows).toHaveCount(4);
    // Top to bottom: the green mark, the empty layer, the red mark, the Background.
    await rows.nth(1).click();
    await expect.poll(() => colourAt(page, SOURCE), { message: 'green lies over red' }).toBe('green');

    await clickToolButton(page, 'clone-stamp');
    await expectToolSelected(page, 'clone-stamp');
    await page.locator('#clone-stamp-size').fill('20');
    const source = await atDocument(page, SOURCE);
    await page.keyboard.down('Alt');
    await page.mouse.click(source.x, source.y);
    await page.keyboard.up('Alt');

    const undo = page.getByTestId('undo-button');
    const redo = page.getByTestId('redo-button');
    const chooseSample = (label: string) =>
      withBarMore(page, async () => {
        await page.getByRole('combobox', { name: 'Sample' }).selectOption({ label });
      });
    // On the empty layer a stroke can change no pixel, so the pixels alone cannot tell a stroke that copied nothing
    // from one that never happened (no source, or refused). Its History entry becoming current can.
    const cloneAtTarget = async () => {
      const target = await atDocument(page, TARGET);
      await page.mouse.click(target.x, target.y);
      await expect(historyRows(page).filter({ hasText: '👈' }), 'the stroke is recorded').toContainText('clone-stamp');
    };
    await withBarMore(page, async () => {
      await expect(page.getByRole('combobox', { name: 'Sample' })).toHaveValue('current-layer');
    });

    // The active layer is empty, so reading it alone copies nothing.
    await cloneAtTarget();
    await expectTarget(page, 'white', 'Current Layer');
    await undo.click();

    await chooseSample('Current & Below');
    await cloneAtTarget();
    await expectTarget(page, 'red', 'Current & Below');
    await undo.click();
    await expectTarget(page, 'white', 'Current & Below undone');

    await chooseSample('All Layers');
    await cloneAtTarget();
    await expectTarget(page, 'green', 'All Layers');
    await undo.click();
    await expectTarget(page, 'white', 'All Layers undone');
    await redo.click();
    await expectTarget(page, 'green', 'All Layers redone');

    // The copy is on the active layer: it outlives the layers it was read from, and goes with its own.
    await rows.nth(0).getByRole('button', { name: 'Hide layer' }).click();
    await rows.nth(2).getByRole('button', { name: 'Hide layer' }).click();
    await expectTarget(page, 'green', 'the sampled layers hidden');
    await undo.click();
    await undo.click();
    await undo.click();
    await expectTarget(page, 'white', 'back before the stroke');
    await redo.click();
    await redo.click();
    await redo.click();
    await expectTarget(page, 'green', 'the history replayed');
    await rows.nth(1).getByRole('button', { name: 'Hide layer' }).click();
    await expectTarget(page, 'white', 'the painted layer hidden');
  });
});
