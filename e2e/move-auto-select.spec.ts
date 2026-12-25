import { expect, test, type Page } from './fixtures/extended-test';
import { documentToCanvasOffset, drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { sampleDocumentPoint } from './helpers/document-sampling';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton } from './helpers/toolbar-helpers';

type Point = { x: number; y: number };

async function canvasBox(page: Page) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('Canvas not found');
  return box;
}

async function draw(page: Page, from: Point, to: Point) {
  await drawLineFromDocument(page, await canvasBox(page), from.x, from.y, to.x, to.y);
}

/** Drag between two document points, measured now because each options bar can resize the canvas. */
async function drag(page: Page, from: Point, to: Point) {
  const box = await canvasBox(page);
  const start = documentToCanvasOffset(box, from.x, from.y);
  const end = documentToCanvasOffset(box, to.x, to.y);
  await page.mouse.move(box.x + start.x, box.y + start.y);
  await page.mouse.down();
  await page.mouse.move(box.x + end.x, box.y + end.y, { steps: 8 });
  await page.mouse.up();
}

const expectInk = (page: Page, { x, y }: Point, inked: boolean) =>
  expect
    .poll(async () => ((await sampleDocumentPoint(page, x, y))?.red ?? 255) < 128, {
      message: `ink at (${x}, ${y})`,
    })
    .toBe(inked);

test.describe('Move tool Auto-Select', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test('clicks through transparent pixels, and off drags the active layer from anywhere', async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();

    // The diagonal is drawn last, so its layer is on top and its box covers the short line.
    await clickToolButton(page, 'draw');
    await draw(page, { x: 160, y: 400 }, { x: 240, y: 400 });
    await draw(page, { x: 120, y: 120 }, { x: 600, y: 480 });
    await clickToolButton(page, 'reposition');
    await expectInk(page, { x: 200, y: 400 }, true);
    await expectInk(page, { x: 360, y: 300 }, true);

    const autoSelect = page.getByRole('checkbox', { name: 'Auto-Select' });
    await expect(autoSelect).toBeChecked();
    await drag(page, { x: 200, y: 400 }, { x: 200, y: 460 });
    await expectInk(page, { x: 200, y: 460 }, true);
    await expectInk(page, { x: 200, y: 400 }, false);
    await expectInk(page, { x: 360, y: 300 }, true);

    // The short line is active now. Off, a press on the diagonal still drags the short line.
    await autoSelect.uncheck();
    await drag(page, { x: 360, y: 300 }, { x: 460, y: 300 });
    await expectInk(page, { x: 300, y: 460 }, true);
    await expectInk(page, { x: 200, y: 460 }, false);
    await expectInk(page, { x: 360, y: 300 }, true);
  });

  test('clicks through the empty part of a text box to the ink underneath', async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();

    await clickToolButton(page, 'draw');
    await draw(page, { x: 300, y: 300 }, { x: 380, y: 300 });
    // A wide text box over the line, holding one narrow glyph at its left end.
    await clickToolButton(page, 'text');
    await expect(page.locator('#text-color')).toBeVisible();
    await drag(page, { x: 100, y: 250 }, { x: 500, y: 350 });
    await expect(page.getByTestId('text-edit-overlay')).toBeVisible();
    await page.keyboard.type('l');
    await page.getByRole('button', { name: 'Commit', exact: true }).click();
    await expect(page.getByTestId('text-edit-overlay')).toBeHidden();

    await clickToolButton(page, 'reposition');
    await expectInk(page, { x: 340, y: 300 }, true);
    await drag(page, { x: 340, y: 300 }, { x: 340, y: 420 });
    await expectInk(page, { x: 340, y: 420 }, true);
    await expectInk(page, { x: 340, y: 300 }, false);
  });
});
