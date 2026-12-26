import { expect, test, type Page } from './fixtures/extended-test';
import { documentToCanvasOffset, drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * PEWORK-1320: what a Type tool press is aimed at.
 *
 * Photoshop is documented to edit the topmost visible type layer under the pointer, to refuse on a locked one
 * instead of starting a new layer, to ignore hidden ones, and to start new type on Shift+click. Nothing here was
 * measured in Photoshop. The filter refusal is pinned by the component tests.
 */

/** Where the existing text is placed, and where later presses aim, in document pixels. */
const TEXT_POINT = { x: 300, y: 200 };
/** Far enough from `TEXT_POINT` that neither an open draft's box nor its handles reach it. */
const DRAFT_POINT = { x: 300, y: 450 };

const overlay = (page: Page) => page.getByTestId('text-edit-overlay');
const layerRows = (page: Page) => page.getByTestId('layer-row');
const historyRows = (page: Page) => page.getByTitle('Click to go back to this state');
const footerStatus = (page: Page) => page.getByTestId('footer-command-status');

/** A document point in page CSS pixels, measured now because each options bar can resize the canvas. */
async function pagePoint(page: Page, { x, y }: { x: number; y: number }) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('type-targeting: the workspace canvas is not visible');
  const offset = documentToCanvasOffset(box, x, y);
  return { x: box.x + offset.x, y: box.y + offset.y };
}

async function clickAt(page: Page, point: { x: number; y: number }, { shift = false } = {}) {
  const at = await pagePoint(page, point);
  if (shift) await page.keyboard.down('Shift');
  await page.mouse.click(at.x, at.y);
  if (shift) await page.keyboard.up('Shift');
}

/** The cursor the person sees over a document point: that of whatever element is on top there. */
async function cursorAt(page: Page, point: { x: number; y: number }) {
  const at = await pagePoint(page, point);
  await page.mouse.move(at.x, at.y);
  return page.evaluate(({ x, y }) => getComputedStyle(document.elementFromPoint(x, y)!).cursor, at);
}

async function selectTextTool(page: Page) {
  await clickToolButton(page, 'text');
  await expect(page.locator('#text-color')).toBeVisible();
}

async function commit(page: Page) {
  await page.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(overlay(page)).toHaveCount(0);
}

/** Type over the pre-selected placeholder of the draft that has just opened. */
async function typeIntoDraft(page: Page, text: string) {
  await expect(overlay(page)).toBeFocused();
  await expect(overlay(page)).toHaveText('Lorem ipsum');
  await page.keyboard.type(text);
  await expect(overlay(page)).toHaveText(text);
}

test.describe('Type tool targeting', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await selectTextTool(page);
    await clickAt(page, TEXT_POINT);
    await typeIntoDraft(page, 'Existing words');
    await commit(page);
    await expect(layerRows(page)).toHaveCount(2);
  });

  test('locked type refuses the press and keeps the open draft; Shift and hiding get past it', async ({ page }) => {
    await page.getByRole('button', { name: /^Lock text / }).click();
    await expect(page.getByRole('button', { name: /^Unlock text / })).toBeVisible();
    await clickAt(page, DRAFT_POINT);
    await typeIntoDraft(page, 'Pending');
    const historyBefore = await historyRows(page).count();

    expect(await cursorAt(page, TEXT_POINT)).toBe('not-allowed');
    await clickAt(page, TEXT_POINT);

    await expect(footerStatus(page)).toHaveAttribute('data-code', 'locked');
    await expect(footerStatus(page)).toContainText('locked');
    await expect(layerRows(page)).toHaveCount(2);
    await expect(historyRows(page)).toHaveCount(historyBefore);
    // Same draft, same caret: typing carries on where it was.
    await expect(overlay(page)).toBeFocused();
    await page.keyboard.type(' draft');
    await expect(overlay(page)).toHaveText('Pending draft');

    // Shift asks for new type over the locked layer, which commits the open draft first.
    await clickAt(page, TEXT_POINT, { shift: true });
    await expect(overlay(page)).toHaveText('Lorem ipsum');
    await expect(layerRows(page)).toHaveCount(3);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(overlay(page)).toHaveCount(0);

    // Hidden type is not a target at all, locked or not. Rows run from the top down, so the first text
    // layer, the locked one, is the second.
    await layerRows(page).nth(1).getByRole('button', { name: 'Hide layer' }).click();
    expect(await cursorAt(page, TEXT_POINT)).not.toBe('not-allowed');
    await clickAt(page, TEXT_POINT);
    await expect(overlay(page)).toHaveText('Lorem ipsum');
    await expect(footerStatus(page)).toHaveCount(0);
  });

  test('the topmost type under the pointer is edited, through a raster layer above it', async ({ page }) => {
    await clickAt(page, TEXT_POINT, { shift: true });
    await typeIntoDraft(page, 'Upper words');
    await commit(page);
    await expect(layerRows(page)).toHaveCount(3);

    await clickToolButton(page, 'draw');
    const box = await getWorkspaceCanvas(page).boundingBox();
    if (!box) throw new Error('type-targeting: the workspace canvas is not visible');
    await drawLineFromDocument(page, box, TEXT_POINT.x - 60, TEXT_POINT.y, TEXT_POINT.x + 60, TEXT_POINT.y);
    await expect(layerRows(page)).toHaveCount(4);
    // Make the LOWER text layer the active one, then go back to Type: the upper one still wins.
    const lowerRow = layerRows(page).nth(2);
    await lowerRow.click();
    await selectTextTool(page);
    await expect(overlay(page)).toHaveCount(0);

    await clickAt(page, TEXT_POINT);

    await expect(overlay(page)).toHaveText('Upper words');
    await expect(layerRows(page)).toHaveCount(4);
  });
});
