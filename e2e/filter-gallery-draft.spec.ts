import path from 'node:path';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import {
  drawLineFromDocument,
  getWorkspaceCanvas,
  loadImageData,
  readWorkspaceDocumentSize,
} from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getUndoButton } from './helpers/history-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-240: a Filter Gallery stack is a draft on the layer it was first previewed on.
 *
 * The document is `fixtures/split-half-red-blue.png` (64x64, red left half, blue right half), with
 * two layers of different colours side by side above it: A over the left half, a copy of the red
 * inverted to CYAN, and B over the right half, a copy of the blue inverted to YELLOW. Each layer's
 * pixels are read at its own point, so a preview on A shows red at A's point and one on B shows
 * blue at B's point, and neither colour is what the other layer or the image below shows there.
 * Pixels are read exactly from the workspace canvas's backing store, not from a screenshot, which
 * colour-manages saturated colours. History is counted as rows of the History panel.
 */
const MOD = 'Control';
const FIXTURE = 'fixtures/split-half-red-blue.png';
const SIZE = { width: 64, height: 64 };
const A_POINT = { x: 16, y: 32 };
const B_POINT = { x: 48, y: 32 };
type Rgb = readonly [number, number, number];
const RED: Rgb = [255, 0, 0];
const BLUE: Rgb = [0, 0, 255];
const CYAN: Rgb = [0, 255, 255];
const YELLOW: Rgb = [255, 255, 0];

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
const layerRows = (page: Page) => page.getByTestId('layer-row');
const layerRow = (page: Page, id: string) => page.locator(`[data-testid="layer-row"][data-layer-id="${id}"]`);
const layerIds = (page: Page) => layerRows(page).evaluateAll((rows) => rows.map((row) => row.dataset.layerId ?? ''));
const entries = (page: Page) => page.getByTestId('filter-gallery-entry');
const apply = (page: Page) => page.getByTestId('filter-gallery-apply');
const cancel = (page: Page) => page.getByTestId('filter-gallery-cancel');
const addInvert = (page: Page) => page.getByTestId('filter-gallery-add-adjustment.invert').click();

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

/** The RGB of the flattened document at A's point and B's point, exactly, from the canvas backing store. */
async function readPoints(page: Page): Promise<{ a: number[]; b: number[] }> {
  const { dataUrl, ratio } = await getWorkspaceCanvas(page).evaluate((node) => ({
    dataUrl: (node as HTMLCanvasElement).toDataURL('image/png'),
    ratio: window.devicePixelRatio,
  }));
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('The workspace canvas did not return a base64 PNG');
  const backing = await loadImageData(Buffer.from(match[1]!, 'base64'));
  if (backing.width !== SIZE.width * ratio || backing.height !== SIZE.height * ratio) {
    throw new Error(`Backing store ${backing.width}x${backing.height} is not the 64x64 document at ${ratio}x`);
  }
  const at = (point: { x: number; y: number }) => {
    const index = (Math.floor(point.y * ratio) * backing.width + Math.floor(point.x * ratio)) * 4;
    return [...backing.data.subarray(index, index + 3)];
  };
  return { a: at(A_POINT), b: at(B_POINT) };
}

/** Polls until A's point and B's point show the given colours. */
async function expectLayers(page: Page, colours: { a: Rgb; b: Rgb }, message: string) {
  await expect.poll(() => readPoints(page), { message }).toEqual({ a: [...colours.a], b: [...colours.b] });
}

const selectLayer = (page: Page, id: string) => layerRow(page, id).getByTestId('layer-row-content').click();

/** Copies a marquee of the active layer to a new layer with Ctrl+J, inverts it, and returns its id. */
async function copyAndInvert(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('the workspace canvas has no box');
  await drawLineFromDocument(page, box, from.x, from.y, to.x, to.y, { steps: 8 }, SIZE);
  await waitForCommittedAnts(page, 'the marquee commits');
  const before = await layerIds(page);
  await page.keyboard.press(`${MOD}+j`);
  await expect(layerRows(page)).toHaveCount(before.length + 1);
  const added = (await layerIds(page)).filter((id) => !before.includes(id));
  expect(added).toHaveLength(1);
  await page.keyboard.press(`${MOD}+d`);
  // Ctrl+J makes the copy the active layer, so Ctrl+I inverts the copy.
  await page.keyboard.press(`${MOD}+i`);
  return added[0]!;
}

/** Opens the split PNG, builds A (cyan, left) and B (yellow, right), selects A, opens the gallery. */
async function twoLayers(page: Page, testInfo: TestInfo) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles(path.join(testInfo.config.rootDir, FIXTURE));
  await expect.poll(() => readWorkspaceDocumentSize(page, 'fixture open')).toEqual(SIZE);
  await expect(layerRows(page)).toHaveCount(1);
  const [background] = await layerIds(page);
  await expectLayers(page, { a: RED, b: BLUE }, 'the opened image');

  await page.keyboard.press('m');
  const a = await copyAndInvert(page, { x: 2, y: 2 }, { x: 30, y: 62 });
  await expectLayers(page, { a: CYAN, b: BLUE }, 'layer A is cyan');
  await selectLayer(page, background!);
  const b = await copyAndInvert(page, { x: 34, y: 2 }, { x: 62, y: 62 });
  await expectLayers(page, { a: CYAN, b: YELLOW }, 'layer B is yellow');
  await expect(layerRows(page)).toHaveCount(3);

  await selectLayer(page, a);
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-filter-gallery-button').click();
  await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
  await expectLayers(page, { a: CYAN, b: YELLOW }, 'the two layers before any filter');
  return { a, b, before: await settledHistoryCount(page) };
}

async function previewInvertOnA(page: Page) {
  await addInvert(page);
  await expect(entries(page)).toHaveCount(1);
  await expectLayers(page, { a: RED, b: YELLOW }, 'the draft previews on A only');
}

test.describe('Filter Gallery: the draft belongs to its layer', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  test('Cancel: selecting B discards A’s draft, and Cancel then cancels only B’s own draft', async ({
    page,
  }, testInfo) => {
    const { b, before } = await twoLayers(page, testInfo);
    await previewInvertOnA(page);

    await selectLayer(page, b);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'A shows its own pixels again and B is untouched');
    await expect(entries(page), 'the stack is emptied').toHaveCount(0);
    await expect(apply(page), 'Apply waits for a filter on B').toBeDisabled();
    await expect(cancel(page), 'there is nothing left to cancel').toBeDisabled();
    await expect(historyRows(page), 'nothing is recorded').toHaveCount(before);

    await addInvert(page);
    await expectLayers(page, { a: CYAN, b: BLUE }, 'the new draft previews on B only');
    await cancel(page).click();
    await expect(entries(page)).toHaveCount(0);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'Cancel restores B and leaves A');
    await expect(historyRows(page), 'nothing is recorded').toHaveCount(before);
  });

  test('Apply: after selecting B, Apply commits only a filter added for B, as one state', async ({
    page,
  }, testInfo) => {
    const { b, before } = await twoLayers(page, testInfo);
    await previewInvertOnA(page);

    await selectLayer(page, b);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'A shows its own pixels again');
    await expect(apply(page)).toBeDisabled();
    await expect(historyRows(page)).toHaveCount(before);

    await addInvert(page);
    await expectLayers(page, { a: CYAN, b: BLUE }, 'the new draft previews on B only');
    await apply(page).click();
    await expect(entries(page)).toHaveCount(0);
    await expectLayers(page, { a: CYAN, b: BLUE }, 'Apply commits B and leaves A');
    await expect(historyRows(page), 'Apply records exactly one state').toHaveCount(before + 1);
    await expect(historyRows(page).first()).toContainText('filter');

    await getUndoButton(page).click();
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'one undo removes it, and A was never changed');
    await expect(historyRows(page)).toHaveCount(before + 1);
  });

  test('switching tools discards the draft instead of committing it', async ({ page }, testInfo) => {
    const { before } = await twoLayers(page, testInfo);
    await previewInvertOnA(page);

    await page.keyboard.press('v');
    await expect(page.getByTestId('filter-gallery-panel')).toHaveCount(0);
    await expectLayers(page, { a: CYAN, b: YELLOW }, 'A shows its own pixels again');
    await expect(historyRows(page), 'the switch records nothing').toHaveCount(before);

    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-filter-gallery-button').click();
    await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
    await expect(entries(page), 'the gallery reopens empty').toHaveCount(0);
    await expect(apply(page)).toBeDisabled();
  });
});
