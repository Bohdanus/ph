import { createHash } from 'node:crypto';

import { expect, type Page, test } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas, loadImageData } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { PAINT_TOOLS_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

/**
 * PEWORK-1299: the Angle, Reflected and Diamond gradients and the Reverse option, in a real browser.
 *
 * Every drag starts at the centre of the 800x600 document and ends 100px to its right, so each shape's
 * level at a document point is a small piece of arithmetic. The fill is black to white, read back from
 * the workspace canvas itself rather than from a screenshot, and compared as a grey level.
 */

type Point = { x: number; y: number };

const FROM: Point = { x: 400, y: 300 };
const TO: Point = { x: 500, y: 300 };
/** A pointer lands on a fractional document pixel, so a level is off by a few steps at these slopes. */
const LEVEL_TOLERANCE = 8;

const PROBES: Record<string, Point> = {
  up: { x: 400, y: 200 },
  left: { x: 300, y: 300 },
  down: { x: 400, y: 400 },
  halfAhead: { x: 450, y: 300 },
  halfBehind: { x: 350, y: 300 },
  insideDiagonal: { x: 425, y: 275 },
  outsideDiagonal: { x: 460, y: 360 },
};

const SHAPES: readonly { type: string; levels: Record<string, number> }[] = [
  // A quarter turn counterclockwise on screen is straight up.
  { type: 'angle', levels: { up: 64, left: 128, down: 191 } },
  { type: 'reflected', levels: { up: 0, halfAhead: 128, halfBehind: 128, left: 255, down: 0 } },
  // The drag ends on a corner: straight up is another, and (460, 360) is past the edge between them.
  { type: 'diamond', levels: { up: 255, halfAhead: 128, insideDiagonal: 128, outsideDiagonal: 255 } },
];

/** A layer covering the whole document: a Draw layer is only as large as its stroke. */
async function openWithFullLayer(page: Page): Promise<void> {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, '#000000', true);
  const before = await signature(page);
  await drag(page, { x: 0, y: 0 }, { x: 800, y: 600 });
  await page.mouse.up();
  await expect.poll(() => signature(page), { message: 'the base stroke is painted' }).not.toBe(before);
  await clickToolButton(page, 'gradient');
  await expectToolSelected(page, 'gradient');
}

/** Presses and moves, leaving the button down so the live preview can be read. */
async function drag(page: Page, from: Point, to: Point): Promise<void> {
  // Measured per drag: a tool switch changes the options bar, and with it the canvas box.
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('Workspace has no bounds');
  const start = documentToCanvasOffset(box, from.x, from.y);
  const end = documentToCanvasOffset(box, to.x, to.y);
  await page.mouse.move(box.x + start.x, box.y + start.y);
  await page.mouse.down();
  await page.mouse.move(box.x + end.x, box.y + end.y, { steps: 10 });
}

async function raster(page: Page) {
  const base64 = await page
    .getByTestId('workspace-canvas')
    .evaluate((node) => (node as HTMLCanvasElement).toDataURL('image/png').split(',')[1]!);
  return loadImageData(Buffer.from(base64, 'base64'));
}

async function signature(page: Page): Promise<string> {
  return createHash('sha256')
    .update(Buffer.from((await raster(page)).data))
    .digest('hex');
}

/** The grey level at each named document point. */
async function levels(page: Page, names: readonly string[]): Promise<Record<string, number>> {
  const image = await raster(page);
  return Object.fromEntries(
    names.map((name) => {
      const { x, y } = PROBES[name]!;
      const column = Math.round((x * image.width) / 800);
      const row = Math.round((y * image.height) / 600);
      return [name, image.data[(row * image.width + column) * 4]!];
    })
  );
}

async function expectLevels(page: Page, expected: Record<string, number>, subject: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const read = await levels(page, Object.keys(expected));
        return Object.entries(expected).filter(([name, level]) => Math.abs(read[name]! - level) > LEVEL_TOLERANCE);
      },
      { message: `${subject}: these points are off their expected grey level` }
    )
    .toEqual([]);
}

test.describe('Gradient types and Reverse', () => {
  test.describe.configure({ timeout: PAINT_TOOLS_TEST_TIMEOUT_MS });

  for (const { type, levels: expected } of SHAPES) {
    test(`${type}: preview, commit, undo and redo paint the same shape, plain and reversed`, async ({ page }) => {
      await openWithFullLayer(page);
      await page.locator('#gradient-type').selectOption(type);

      for (const reversed of [false, true]) {
        const reverse = page.getByRole('checkbox', { name: 'Reverse' });
        await reverse.setChecked(reversed);
        const wanted = Object.fromEntries(
          Object.entries(expected).map(([name, level]) => [name, reversed ? 255 - level : level])
        );
        const before = await signature(page);

        await drag(page, FROM, TO);
        await expectLevels(page, wanted, `${type} preview`);
        const preview = await signature(page);
        await page.mouse.up();
        await expect.poll(() => signature(page), { message: 'the commit matches the preview' }).toBe(preview);

        await page.getByTestId('undo-button').click();
        await expect.poll(() => signature(page), { message: 'one undo removes the whole fill' }).toBe(before);
        await page.getByTestId('redo-button').click();
        await expect.poll(() => signature(page), { message: 'redo replays the same pixels' }).toBe(preview);
        await expectLevels(page, wanted, `${type} redo`);
      }
    });
  }

  test('Type and Reverse stay reachable on a tablet and survive a reload', async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1180 });
    await openWithFullLayer(page);
    await page.locator('#gradient-type').selectOption('diamond');
    const reverse = page.getByRole('checkbox', { name: 'Reverse' });
    await reverse.scrollIntoViewIfNeeded();
    await expect(reverse).toBeInViewport();
    await reverse.check();

    await expect
      .poll(() => page.evaluate(() => window.localStorage.getItem('lightshopy:tool-settings')))
      .toContain('"reverse":true');
    await page.reload();
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await clickToolButton(page, 'gradient');

    await expect(page.locator('#gradient-type')).toHaveValue('diamond');
    await expect(page.getByRole('checkbox', { name: 'Reverse' })).toBeChecked();
  });
});
