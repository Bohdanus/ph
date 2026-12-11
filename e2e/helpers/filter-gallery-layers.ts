import path from 'node:path';
import { expect, type Page, type TestInfo } from '../fixtures/extended-test';
import { drawLineFromDocument, getWorkspaceCanvas, loadImageData, readWorkspaceDocumentSize } from './canvas-helpers';
import { expectNoDiscardPrompt } from './discard-prompt';
import { waitForCommittedAnts } from './selection-ants';

/**
 * The two-layer document the Filter Gallery draft specs share (PEWORK-240, PEWORK-261).
 *
 * The document is `fixtures/split-half-red-blue.png` (64x64, red left half, blue right half), with
 * two layers of different colours side by side above it: A over the left half, a copy of the red
 * inverted to CYAN, and B over the right half, a copy of the blue inverted to YELLOW. Each layer's
 * pixels are read at its own point, so a preview on A shows red at A's point and one on B shows
 * blue at B's point, and neither colour is what the other layer or the image below shows there.
 * Pixels are read exactly from the workspace canvas's backing store, not from a screenshot, which
 * colour-manages saturated colours. History is counted as rows of the History panel.
 */
export const MOD = 'Control';
export const SPLIT_FIXTURE = 'fixtures/split-half-red-blue.png';
export const SIZE = { width: 64, height: 64 };
export const A_POINT = { x: 16, y: 32 };
export const B_POINT = { x: 48, y: 32 };
export type Rgb = readonly [number, number, number];
export const RED: Rgb = [255, 0, 0];
export const BLUE: Rgb = [0, 0, 255];
export const CYAN: Rgb = [0, 255, 255];
export const YELLOW: Rgb = [255, 255, 0];

export const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
export const layerRows = (page: Page) => page.getByTestId('layer-row');
export const layerRow = (page: Page, id: string) => page.locator(`[data-testid="layer-row"][data-layer-id="${id}"]`);
export const layerIds = (page: Page) =>
  layerRows(page).evaluateAll((rows) => rows.map((row) => row.dataset.layerId ?? ''));
export const entries = (page: Page) => page.getByTestId('filter-gallery-entry');
export const apply = (page: Page) => page.getByTestId('filter-gallery-apply');
export const cancel = (page: Page) => page.getByTestId('filter-gallery-cancel');
export const addInvert = (page: Page) => page.getByTestId('filter-gallery-add-adjustment.invert').click();
export const selectLayer = (page: Page, id: string) => layerRow(page, id).getByTestId('layer-row-content').click();

export async function settledHistoryCount(page: Page): Promise<number> {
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
export async function readPoints(page: Page): Promise<{ a: number[]; b: number[] }> {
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
export async function expectLayers(page: Page, colours: { a: Rgb; b: Rgb }, message: string) {
  await expect.poll(() => readPoints(page), { message }).toEqual({ a: [...colours.a], b: [...colours.b] });
}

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

/** Opens the split PNG as the only layer, the Background, and returns its id. */
export async function openSplitImage(page: Page, testInfo: TestInfo): Promise<string> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles(path.join(testInfo.config.rootDir, SPLIT_FIXTURE));
  await expect.poll(() => readWorkspaceDocumentSize(page, 'fixture open')).toEqual(SIZE);
  await expect(layerRows(page)).toHaveCount(1);
  await expectLayers(page, { a: RED, b: BLUE }, 'the opened image');
  return (await layerIds(page))[0]!;
}

/** Builds A (cyan, left) and B (yellow, right) over the split PNG, and selects A. */
export async function buildTwoLayers(page: Page, testInfo: TestInfo) {
  const background = await openSplitImage(page, testInfo);
  await page.keyboard.press('m');
  const a = await copyAndInvert(page, { x: 2, y: 2 }, { x: 30, y: 62 });
  await expectLayers(page, { a: CYAN, b: BLUE }, 'layer A is cyan');
  await selectLayer(page, background);
  const b = await copyAndInvert(page, { x: 34, y: 2 }, { x: 62, y: 62 });
  await expectLayers(page, { a: CYAN, b: YELLOW }, 'layer B is yellow');
  await expect(layerRows(page)).toHaveCount(3);
  await selectLayer(page, a);
  return { background, a, b };
}

export async function openFilterGallery(page: Page) {
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-filter-gallery-button').click();
  await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
}

/** Builds the two layers, selects A and opens the gallery; returns the ids and the settled history count. */
export async function twoLayers(page: Page, testInfo: TestInfo) {
  const layers = await buildTwoLayers(page, testInfo);
  await openFilterGallery(page);
  await expectLayers(page, { a: CYAN, b: YELLOW }, 'the two layers before any filter');
  return { ...layers, before: await settledHistoryCount(page) };
}

export async function previewInvertOnA(page: Page) {
  await addInvert(page);
  await expect(entries(page)).toHaveCount(1);
  await expectLayers(page, { a: RED, b: YELLOW }, 'the draft previews on A only');
}
