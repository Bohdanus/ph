import { expect, type Page, test } from './fixtures/extended-test';
import { documentToCanvasOffset, drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { sampleDocumentPoint } from './helpers/document-sampling';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected, withBarMore } from './helpers/toolbar-helpers';

/**
 * PEWORK-1300, the Paint Bucket's All Layers, on real canvas pixels. The seeded 800x600 white
 * document gets a black line down its middle on one layer and an empty layer on top. The region a
 * click finds is bounded only by the line, which the empty active layer does not hold.
 */

const LINE_X = 400;
const LEFT = { x: 200, y: 300 };
const NEAR_LEFT = { x: 370, y: 300 };
const NEAR_RIGHT = { x: 430, y: 300 };
const RIGHT = { x: 600, y: 300 };

type Colour = 'red' | 'white' | 'black';

const colourAt = async (page: Page, point: { x: number; y: number }): Promise<Colour | 'other'> => {
  const pixel = await sampleDocumentPoint(page, point.x, point.y);
  if (!pixel) return 'other';
  const { red, green, blue } = pixel;
  if (red > 170 && green < 40 && blue < 40) return 'red';
  if (Math.min(red, green, blue) > 240) return 'white';
  if (Math.max(red, green, blue) < 40) return 'black';
  return 'other';
};

/** Polls the composited document at the four points either side of the line, and on it. */
const expectDocument = async (page: Page, left: Colour, line: Colour, right: Colour, step: string) => {
  await expect
    .poll(
      async () => [
        await colourAt(page, LEFT),
        await colourAt(page, NEAR_LEFT),
        await colourAt(page, { x: LINE_X, y: 300 }),
        await colourAt(page, NEAR_RIGHT),
        await colourAt(page, RIGHT),
      ],
      { message: step }
    )
    .toEqual([left, left, line, right, right]);
};

const clickDocument = async (page: Page, point: { x: number; y: number }) => {
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  const at = documentToCanvasOffset(box, point.x, point.y);
  await page.mouse.click(box.x + at.x, box.y + at.y);
};

test.describe('Paint Bucket All Layers', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test('fills up to another layer’s line, on the active layer only, and replays the same', async ({ page }) => {
    await page.goto('/');
    const rows = page.getByTitle('Drag to reorder');
    await expect(rows.filter({ hasText: 'Blank 1' })).toBeVisible();
    await expectDocument(page, 'white', 'white', 'white', 'the seeded document');

    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#000000', true);
    await page.getByRole('slider', { name: /^Size/ }).fill('20');
    await page.getByRole('slider', { name: /^Opacity/ }).fill('1');
    const box = (await getWorkspaceCanvas(page).boundingBox())!;
    await drawLineFromDocument(page, box, LINE_X, 4, LINE_X, 596, { steps: 8 });
    await expect(rows).toHaveCount(2);
    await expectDocument(page, 'white', 'black', 'white', 'the line on its own layer');

    await page.getByTestId('layers-new-layer-button').click();
    await expect(rows).toHaveCount(3);

    await clickToolButton(page, 'paint-bucket');
    await expectToolSelected(page, 'paint-bucket');
    await setForegroundColor(page, '#cc0000', true);
    const undo = page.getByTestId('undo-button');
    const redo = page.getByTestId('redo-button');

    // Off, the empty layer matches itself and fills the whole document, over the line.
    await clickDocument(page, LEFT);
    await expectDocument(page, 'red', 'red', 'red', 'the option-off fill');
    await undo.click();
    await expectDocument(page, 'white', 'black', 'white', 'the option-off fill undone');

    await withBarMore(page, async () => {
      const allLayers = page.getByRole('checkbox', { name: 'All Layers' });
      await expect(allLayers).not.toBeChecked();
      await allLayers.check();
    });
    await clickDocument(page, LEFT);
    await expectDocument(page, 'red', 'black', 'white', 'the fill stops at the other layer’s line');

    // Hiding the line layer: the paint is not on it, and it is shaped as the line was when filled.
    await rows.nth(1).getByRole('button', { name: 'Hide layer' }).click();
    await expectDocument(page, 'red', 'white', 'white', 'the line hidden after the fill');

    await undo.click();
    await expectDocument(page, 'red', 'black', 'white', 'the hide undone');
    await undo.click();
    await expectDocument(page, 'white', 'black', 'white', 'the fill undone');
    await redo.click();
    await expectDocument(page, 'red', 'black', 'white', 'the fill redone');
    await redo.click();
    await expectDocument(page, 'red', 'white', 'white', 'the hide redone');

    // Hiding the painted layer takes all the red with it.
    await rows.nth(0).getByRole('button', { name: 'Hide layer' }).click();
    await expectDocument(page, 'white', 'white', 'white', 'the painted layer hidden');
  });
});
