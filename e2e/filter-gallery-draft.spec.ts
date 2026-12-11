import { expect, test, type Page } from './fixtures/extended-test';
import { drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { sampleDocumentPoint } from './helpers/document-sampling';
import { getUndoButton } from './helpers/history-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-240: a Filter Gallery stack is a draft on the layer it was first previewed on.
 *
 * The document has two layers side by side, so each one's pixels are read at its own point:
 * layer A is the LEFT half, inverted to black, and layer B is the RIGHT half, left white over the
 * white backing image. A filter preview on A turns the left point white, and one on B turns the
 * right point black. History is counted as rows of the History panel.
 */
const MOD = 'Control';
const A_POINT = { x: 200, y: 300 };
const B_POINT = { x: 600, y: 300 };
const BLACK = 0;
const WHITE = 255;

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
const layerRows = (page: Page) => page.getByTestId('layer-row');
const entries = (page: Page) => page.getByTestId('filter-gallery-entry');
const apply = (page: Page) => page.getByTestId('filter-gallery-apply');
const cancel = (page: Page) => page.getByTestId('filter-gallery-cancel');

async function settledHistoryCount(page: Page): Promise<number> {
  let previous = -1;
  await expect
    .poll(
      async () => {
        const current = await historyRows(page).count();
        const stable = current === previous;
        previous = current;
        return stable;
      },
      { message: 'the History panel settles', intervals: [750], timeout: 15_000 }
    )
    .toBe(true);
  return previous;
}

/** Polls until the left (A) and right (B) points show the given grey levels. */
async function expectLayers(page: Page, levels: { a: number; b: number }, message: string) {
  await expect
    .poll(
      async () => {
        const read = async (point: { x: number; y: number }) => {
          const colour = await sampleDocumentPoint(page, point.x, point.y);
          return colour ? [colour.red, colour.green, colour.blue] : null;
        };
        return { a: await read(A_POINT), b: await read(B_POINT) };
      },
      { message }
    )
    .toEqual({ a: [levels.a, levels.a, levels.a], b: [levels.b, levels.b, levels.b] });
}

async function copyRegionToLayer(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('the workspace canvas has no box');
  await drawLineFromDocument(page, box, from.x, from.y, to.x, to.y, { steps: 8 });
  await waitForCommittedAnts(page, 'the marquee commits');
  const before = await layerRows(page).count();
  await page.keyboard.press(`${MOD}+j`);
  await expect(layerRows(page)).toHaveCount(before + 1);
  await page.keyboard.press(`${MOD}+d`);
}

const rowContent = (page: Page, index: number) => layerRows(page).nth(index).getByTestId('layer-row-content');
const layerNames = { a: '', b: '' };
const selectLayer = (page: Page, name: string) =>
  layerRows(page).filter({ hasText: name }).getByTestId('layer-row-content').click();
const selectA = (page: Page) => selectLayer(page, layerNames.a);
const selectB = (page: Page) => selectLayer(page, layerNames.b);

/** Two layers: A (left, black) and B (right, white), side by side over the white backing image. */
async function twoLayers(page: Page) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await page.keyboard.press('m');
  await copyRegionToLayer(page, { x: 20, y: 20 }, { x: 380, y: 580 });
  // Rows are listed top first, and Ctrl+J puts its copy at the top.
  layerNames.a = (await rowContent(page, 0).innerText()).trim();
  await page.keyboard.press(`${MOD}+i`);
  await expectLayers(page, { a: BLACK, b: WHITE }, 'layer A is black');

  // Ctrl+J copies from the active layer, so B is copied from the backing image (the bottom row).
  await rowContent(page, 1).click();
  await copyRegionToLayer(page, { x: 420, y: 20 }, { x: 780, y: 580 });
  layerNames.b = (await rowContent(page, 0).innerText()).trim();
  await expect(layerRows(page)).toHaveCount(3);
  expect(layerNames.a).not.toBe(layerNames.b);
  await selectA(page);
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-filter-gallery-button').click();
  await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
  await expectLayers(page, { a: BLACK, b: WHITE }, 'the two layers before any filter');
  return settledHistoryCount(page);
}

async function previewInvertOnA(page: Page) {
  await page.getByTestId('filter-gallery-add-adjustment.invert').click();
  await expect(entries(page)).toHaveCount(1);
  await expectLayers(page, { a: WHITE, b: WHITE }, 'the draft previews on A only');
}

test.describe('Filter Gallery: the draft belongs to its layer', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  test('selecting another layer discards the draft, and Cancel then cancels only the new layer’s draft', async ({
    page,
  }) => {
    const before = await twoLayers(page);
    await previewInvertOnA(page);

    await selectB(page);
    await expectLayers(page, { a: BLACK, b: WHITE }, 'A shows its own pixels again and B is untouched');
    await expect(entries(page), 'the stack is emptied').toHaveCount(0);
    await expect(apply(page), 'Apply waits for a filter on B').toBeDisabled();
    await expect(cancel(page), 'there is nothing left to cancel').toBeDisabled();

    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expectLayers(page, { a: BLACK, b: BLACK }, 'the new draft previews on B only');
    await cancel(page).click();
    await expect(entries(page)).toHaveCount(0);
    await expectLayers(page, { a: BLACK, b: WHITE }, 'Cancel restores B and leaves A');
    await expect(historyRows(page), 'nothing is recorded').toHaveCount(before);
  });

  test('after selecting another layer, Apply commits only a filter added for that layer', async ({ page }) => {
    const before = await twoLayers(page);
    await previewInvertOnA(page);

    await selectB(page);
    await expectLayers(page, { a: BLACK, b: WHITE }, 'A shows its own pixels again');
    await expect(apply(page)).toBeDisabled();
    await expect(historyRows(page)).toHaveCount(before);

    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expectLayers(page, { a: BLACK, b: BLACK }, 'the new draft previews on B only');
    await apply(page).click();
    await expect(entries(page)).toHaveCount(0);
    await expectLayers(page, { a: BLACK, b: BLACK }, 'Apply commits B and leaves A');
    await expect(historyRows(page), 'Apply records exactly one state').toHaveCount(before + 1);
    await expect(historyRows(page).first()).toContainText('filter');

    await getUndoButton(page).click();
    await expectLayers(page, { a: BLACK, b: WHITE }, 'one undo removes it, and A was never changed');
  });

  test('switching tools discards the draft instead of committing it', async ({ page }) => {
    const before = await twoLayers(page);
    await previewInvertOnA(page);

    await page.keyboard.press('v');
    await expect(page.getByTestId('filter-gallery-panel')).toHaveCount(0);
    await expectLayers(page, { a: BLACK, b: WHITE }, 'A shows its own pixels again');
    await expect(historyRows(page), 'the switch records nothing').toHaveCount(before);

    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-filter-gallery-button').click();
    await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
    await expect(entries(page), 'the gallery reopens empty').toHaveCount(0);
    await expect(apply(page)).toBeDisabled();
  });
});
