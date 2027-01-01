import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { initializeCanvas, readPsd, type Layer as PsdLayer, type Psd } from 'ag-psd';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import {
  documentToCanvasOffset,
  drawLine,
  getWorkspaceCanvas,
  loadImageData,
  readWorkspaceDocumentSize,
  type BoundingBox,
  type ImageDataResult,
} from './helpers/canvas-helpers';
import { acceptDiscardPromptIfPresent, expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getRedoButton, getUndoButton, newestOf } from './helpers/history-helpers';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { fillSaveDialog, openSaveDialog, submitSaveDialogForDownload, type ExportFormat } from './export/helpers';

/**
 * PEWORK-239: Invert, Curves and the Filter Gallery on the Background, and the reasons they give
 * when they cannot run.
 *
 * The operator decision of 2026-12-11 (`docs/HISTORY-MIGRATION.md`, "Operator rulings"): as in
 * Photoshop, the three commands edit the Background (the bedrock layer an opened image or a New
 * Image becomes) in place. It stays the Background, nothing is converted, and each apply is one
 * History state. The paint tools keep their refusal; that is not tested here.
 *
 * The first block pins the in-place edit. Pixels are read exactly, from the workspace canvas's
 * backing store at document resolution, so "undo restores" means the same bytes, not a sample
 * within a tolerance. History is counted as rows of the History panel.
 *
 * The second block pins what still refuses, and that it says why where the user is looking: a
 * layer locked with the Layers panel's lock (the app's only lock, a full lock), and a layer above
 * the pixel limit. Invert has no panel, so `Ctrl+I` reports in the footer; the Filter Gallery and
 * Curves report beside an Apply disabled for the reason; the Invert menu item names it.
 */
const MOD = 'Control';
const PHOTO = 'fixtures/landscape-photo.jpg';
const PHOTO_SIZE = { width: 960, height: 640 };
/** The Layers panel's lock button for the photo, which keeps its file name. Disabled: it is the Background. */
const PHOTO_LOCK = /^Lock landscape-photo/;
/** 64x64: columns 0-31 are rgb(255, 0, 0), columns 32-63 rgb(0, 0, 255); see `fixtures/README.md`. */
const SPLIT_PNG = 'fixtures/split-half-red-blue.png';
const SPLIT_PNG_LOCK = /^Lock split-half/;
/** A Rectangle Tool layer is named after its tool. */
const SHAPE_LOCK = /^Lock shape/;
const SHAPE_UNLOCK = /^Unlock shape/;
const PSD_FORMAT: ExportFormat = { label: 'Photoshop PSD (layers)', extension: '.psd', verification: 'container' };

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
const layerRows = (page: Page) => page.getByTestId('layer-row');
const layerRow = (page: Page, id: string) => page.locator(`[data-testid="layer-row"][data-layer-id="${id}"]`);
const galleryNotice = (page: Page) => page.getByTestId('raster-command-notice');
const footerStatus = (page: Page) => page.getByTestId('footer-command-status');
const convertButton = (page: Page) => page.getByTestId('layers-convert-background-button');

/** The History row count once it has stopped changing, so a count is never read mid-commit. */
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

/** Layer ids in the panel's order, top first. The Background is the last row. */
const layerIds = (page: Page) => layerRows(page).evaluateAll((rows) => rows.map((row) => row.dataset.layerId ?? ''));

async function openFixture(page: Page, testInfo: TestInfo, fixture: string, size: { width: number; height: number }) {
  const fileChooserPromise = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles(path.join(testInfo.config.rootDir, fixture));
  await expect.poll(() => readWorkspaceDocumentSize(page, 'fixture open')).toEqual(size);
  await expect(layerRows(page)).toHaveCount(1);
}

async function openFilterGallery(page: Page) {
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-filter-gallery-button').click();
  await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
}

async function openAdjustments(page: Page) {
  await page.getByTestId('header-image-menu-button').click();
  await page.getByTestId('image-menu-adjustments-button').click();
}

/** Opens `Image ▸ Adjustments`, checks the Invert item, and closes the menu again. */
async function expectInvertMenuItem(page: Page, reason: string | null) {
  await openAdjustments(page);
  const item = page.getByTestId('image-menu-adjustments-invert-button');
  const reasonLine = page.getByTestId('image-menu-adjustments-invert-reason');
  if (reason === null) {
    await expect(item).toBeEnabled();
    await expect(reasonLine).toHaveCount(0);
  } else {
    await expect(item).toBeDisabled();
    await expect(reasonLine).toHaveText(reason);
    await expect(item).toHaveAttribute('title', reason);
  }
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('image-menu-adjustments')).toHaveCount(0);
}

/** Makes `id` the active layer, proven by the Layers panel's lock button now naming it. */
async function selectLayerRow(page: Page, id: string, lockName: RegExp) {
  await layerRow(page, id).getByTestId('layer-row-content').click();
  await expect(page.getByRole('button', { name: lockName })).toBeVisible();
}

/** The document's flattened pixels, exactly: the canvas backing store, one sample per document pixel. */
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

/** How two rasters differ, for a failure message: the differing pixel count and the first few. */
function describeDifference(actual: ImageDataResult, expected: ImageDataResult): string {
  if (actual.width !== expected.width || actual.height !== expected.height) {
    return `size ${actual.width}x${actual.height}, expected ${expected.width}x${expected.height}`;
  }
  let differing = 0;
  const first: string[] = [];
  for (let index = 0; index < expected.data.length; index += 4) {
    const have = [...actual.data.subarray(index, index + 4)];
    const want = [...expected.data.subarray(index, index + 4)];
    if (have.every((value, channel) => value === want[channel])) continue;
    differing += 1;
    if (first.length < 3) {
      const pixel = index / 4;
      first.push(`(${pixel % expected.width}, ${Math.floor(pixel / expected.width)}) ${have} != ${want}`);
    }
  }
  return `${differing} pixels differ: ${first.join('; ')}`;
}

/** Waits until the flattened pixels equal `expected` exactly. */
async function expectRaster(page: Page, expected: ImageDataResult, message: string): Promise<void> {
  try {
    await expect.poll(async () => sameRaster(await readDocumentRaster(page), expected), { message }).toBe(true);
  } catch (error) {
    const detail = describeDifference(await readDocumentRaster(page), expected);
    throw new Error(`${message}: ${detail}`, { cause: error });
  }
}

/** Waits until the flattened pixels differ from `previous` and have stopped changing, and returns them. */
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

async function canvasBox(page: Page): Promise<BoundingBox> {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The workspace canvas has no box');
  return box;
}

type Rect = Readonly<{ x1: number; y1: number; x2: number; y2: number }>;

/**
 * Draws `rect` with the Rectangle Tool, which commits it as a new layer above the active one: a
 * black outline 5 document pixels wide, centred on the rectangle's edge, and nothing inside.
 */
async function drawRectangleLayer(page: Page, rect: Rect, documentSize: { width: number; height: number }) {
  const rows = await layerRows(page).count();
  await openToolFlyout(page, 'shape');
  await selectFromFlyout(page, { toolName: 'shape', label: 'Rectangle Tool' });
  const box = await canvasBox(page);
  const start = documentToCanvasOffset(box, rect.x1, rect.y1, documentSize);
  const end = documentToCanvasOffset(box, rect.x2, rect.y2, documentSize);
  await drawLine(page, box, start.x, start.y, end.x, end.y, { steps: 10 });
  await expect(layerRows(page), 'the rectangle is its own layer').toHaveCount(rows + 1);
}

/** How far the centre of pixel (x, y) is from `rect`'s outline, in document pixels. */
function outlineDistance(rect: Rect, x: number, y: number): number {
  const cx = x + 0.5;
  const cy = y + 0.5;
  const inside = cx >= rect.x1 && cx <= rect.x2 && cy >= rect.y1 && cy <= rect.y2;
  if (inside) return Math.min(cx - rect.x1, rect.x2 - cx, cy - rect.y1, rect.y2 - cy);
  const dx = Math.max(rect.x1 - cx, 0, cx - rect.x2);
  const dy = Math.max(rect.y1 - cy, 0, cy - rect.y2);
  return Math.hypot(dx, dy);
}

type Command = 'Filter Gallery' | 'Curves' | 'Ctrl+I';

/**
 * Undo and redo by keyboard. The header's buttons are covered right after an Apply by
 * `header-undo-after-apply.spec.ts` (PEWORK-260: the Curves panel used to spill over the menu bar
 * and take their clicks), so the keys here keep the two specs' failures apart.
 */
const undo = (page: Page) => page.keyboard.press(`${MOD}+z`);
const redo = (page: Page) => page.keyboard.press(`${MOD}+Shift+z`);

/** Runs `command` on the active layer through its own surface, and returns the History label it adds. */
async function runCommand(page: Page, command: Command): Promise<RegExp> {
  switch (command) {
    case 'Filter Gallery': {
      await openFilterGallery(page);
      await page.getByTestId('filter-gallery-add-adjustment.invert').click();
      await page.getByTestId('filter-gallery-apply').click();
      await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
      return /filter/i;
    }
    case 'Curves': {
      await openAdjustments(page);
      await page.getByTestId('image-menu-adjustments-curves-button').click();
      const editor = page.getByTestId('curve-editor');
      await expect(editor).toBeVisible();
      // A click on empty plot space adds a knot there: input 50% to output 70%, a midtone lift.
      const plot = await editor.boundingBox();
      if (!plot) throw new Error('The curve editor has no box');
      await page.mouse.click(plot.x + plot.width * 0.5, plot.y + plot.height * 0.3);
      await expect(page.getByTestId('curve-knot')).toHaveCount(3);
      await page.getByTestId('curves-apply').click();
      return /curves/i;
    }
    case 'Ctrl+I': {
      await page.keyboard.press(`${MOD}+i`);
      return /invert/i;
    }
  }
}

/**
 * Checks the flattened pixels after `command` against those before it. `covered` pixels are under
 * an opaque layer above the Background and must not change; `uncovered` ones show the Background
 * alone and must show the edit. Pixels that are neither are skipped. Invert is exact: 255 minus
 * each colour channel. The Curves lift only brightens.
 */
function expectEdited(
  command: Command,
  before: ImageDataResult,
  after: ImageDataResult,
  covered: (x: number, y: number) => boolean,
  uncovered: (x: number, y: number) => boolean
) {
  expect(after.width).toBe(before.width);
  expect(after.height).toBe(before.height);
  let brightened = 0;
  let coveredCount = 0;
  const mismatches: string[] = [];
  for (let y = 0; y < before.height; y += 1) {
    for (let x = 0; x < before.width; x += 1) {
      const index = (y * before.width + x) * 4;
      const was = before.data.subarray(index, index + 4);
      const is = after.data.subarray(index, index + 4);
      let ok = true;
      if (covered(x, y)) {
        coveredCount += 1;
        ok = was.every((value, channel) => is[channel] === value);
      } else if (uncovered(x, y)) {
        ok = is[3] === was[3];
        for (let channel = 0; channel < 3; channel += 1) {
          if (command === 'Curves') {
            ok &&= is[channel]! >= was[channel]!;
            if (is[channel]! > was[channel]!) brightened += 1;
          } else {
            ok &&= is[channel] === 255 - was[channel]!;
          }
        }
      }
      if (!ok && mismatches.length < 5) mismatches.push(`(${x}, ${y}) ${[...was]} -> ${[...is]}`);
    }
  }
  expect(mismatches, `${command}: pixels the edit should and should not have changed`).toEqual([]);
  if (command === 'Curves') expect(brightened, 'the Curves lift brightened the Background').toBeGreaterThan(1000);
  return coveredCount;
}

test.describe('Invert, Curves and the Filter Gallery edit the Background in place', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  for (const command of ['Filter Gallery', 'Curves', 'Ctrl+I'] as const) {
    test(`${command} on an opened photo: one History state, still the Background, undo and redo exact`, async ({
      page,
    }, testInfo) => {
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      await openFixture(page, testInfo, PHOTO, PHOTO_SIZE);
      const [background] = await layerIds(page);
      const original = await readDocumentRaster(page);
      const before = await settledHistoryCount(page);
      await expect(convertButton(page)).toBeVisible();

      const label = await runCommand(page, command);

      const edited = await changedRaster(page, original, `${command} changes the photo`);
      expectEdited(
        command,
        original,
        edited,
        () => false,
        () => true
      );
      await expect(historyRows(page), 'one History state').toHaveCount(before + 1);
      await expect(newestOf(historyRows(page))).toContainText(label);
      await expect(footerStatus(page), 'no reason is shown').toHaveCount(0);
      // Still the Background, in place: the same single row, its lock still unavailable, and the
      // panel still offering to convert it.
      expect(await layerIds(page)).toEqual([background]);
      await expect(convertButton(page)).toBeVisible();
      await expect(page.getByRole('button', { name: PHOTO_LOCK })).toBeDisabled();
      await expect.poll(() => readWorkspaceDocumentSize(page, 'after edit')).toEqual(PHOTO_SIZE);

      await undo(page);
      await expectRaster(page, original, 'undo restores the original pixels exactly');
      await redo(page);
      await expectRaster(page, edited, 'redo restores the edited pixels exactly');
      await expect(historyRows(page)).toHaveCount(before + 1);
      expect(await layerIds(page)).toEqual([background]);
      await expect(convertButton(page)).toBeVisible();
    });

    test(`${command} on the Background under another layer leaves that layer untouched`, async ({ page }, testInfo) => {
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      await openFixture(page, testInfo, PHOTO, PHOTO_SIZE);
      const rect = { x1: 300, y1: 200, x2: 660, y2: 440 };
      await drawRectangleLayer(page, rect, PHOTO_SIZE);
      const [top, background] = await layerIds(page);
      await selectLayerRow(page, background!, PHOTO_LOCK);
      const original = await readDocumentRaster(page);
      const before = await settledHistoryCount(page);

      const label = await runCommand(page, command);

      const edited = await changedRaster(page, original, `${command} changes the Background`);
      // The outline's opaque core, within a pixel of the edge, is the other layer's own black and
      // must not change; four pixels away, inside or out, only the Background shows.
      const covered = expectEdited(
        command,
        original,
        edited,
        (x, y) => outlineDistance(rect, x, y) <= 1,
        (x, y) => outlineDistance(rect, x, y) >= 4
      );
      expect(covered, 'the outline was sampled').toBeGreaterThan(1000);
      await expect(historyRows(page), 'one History state').toHaveCount(before + 1);
      await expect(newestOf(historyRows(page))).toContainText(label);
      expect(await layerIds(page), 'the same two layers, the Background still at the bottom').toEqual([
        top,
        background,
      ]);
      await expect(page.getByRole('button', { name: PHOTO_LOCK }), 'the Background is still active').toBeDisabled();

      await undo(page);
      await expectRaster(page, original, 'undo restores both layers exactly');
      await redo(page);
      await expectRaster(page, edited, 'redo restores the edit exactly');
      expect(await layerIds(page)).toEqual([top, background]);
    });
  }

  test('an opened PNG, cropped, under a distinct layer: Cancel, Apply, undo, redo, and a PSD reopen', async ({
    page,
  }, testInfo) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS * 3);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openFixture(page, testInfo, SPLIT_PNG, { width: 64, height: 64 });

    // Crop to x 16-48, y 8-40: the frame's origin moves to (16, 8) and its size to 32x32.
    await clickToolButton(page, 'crop');
    await expect(page.locator('#aspect-ratio')).toBeVisible();
    const box = await canvasBox(page);
    const cropStart = documentToCanvasOffset(box, 16, 8, { width: 64, height: 64 });
    const cropEnd = documentToCanvasOffset(box, 48, 40, { width: 64, height: 64 });
    await drawLine(page, box, cropStart.x, cropStart.y, cropEnd.x, cropEnd.y, { steps: 10 });
    await page.keyboard.press('Enter');
    const FRAME = { x: 16, y: 8, width: 32, height: 32 };
    await expect.poll(() => readWorkspaceDocumentSize(page, 'crop')).toEqual({ width: 32, height: 32 });
    // The fixture's split, at document column 32, now sits at frame column 16: the origin's x is
    // exact here, and the PSD below pins both coordinates.
    await expectRaster(page, splitRaster(32, 32, 16, RED, BLUE), 'the cropped frame shows columns 16-47');

    // A distinct layer above the Background, across the split inside the cropped frame.
    await drawRectangleLayer(page, { x1: 6, y1: 10, x2: 26, y2: 22 }, { width: 32, height: 32 });
    const [top, background] = await layerIds(page);
    await selectLayerRow(page, background!, SPLIT_PNG_LOCK);
    const exports = path.join(testInfo.outputDir, 'exports');
    await mkdir(exports, { recursive: true });
    const beforePsd = await exportPsd(page, path.join(exports, 'before.psd'));
    expectFrame(beforePsd, FRAME);
    const [psdBackground, psdTop] = beforePsd.children!;
    expectLayerPixels(psdBackground!, 'the Background as opened', (x) => (x < 32 ? RED : BLUE));
    const topLayer = layerRaster(psdTop!);
    const original = await readDocumentRaster(page);
    expect(sameRaster(original, flatten(beforePsd)), 'the canvas is the two layers, flattened').toBe(true);
    const before = await settledHistoryCount(page);

    // (a) A preview, then Cancel: nothing changes and nothing is recorded.
    await openFilterGallery(page);
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await changedRaster(page, original, 'the preview shows on the Background');
    await expect(historyRows(page), 'a preview records nothing').toHaveCount(before);
    await page.getByTestId('filter-gallery-cancel').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
    await expectRaster(page, original, 'Cancel restores the Background exactly');
    await expect(historyRows(page), 'Cancel records nothing').toHaveCount(before);
    expect(await layerIds(page)).toEqual([top, background]);

    // (b) A preview, then Apply: one filter History state, added by Apply alone.
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await changedRaster(page, original, 'the preview shows on the Background');
    await expect(historyRows(page)).toHaveCount(before);
    await page.getByTestId('filter-gallery-apply').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
    await expect(historyRows(page), 'Apply records one History state').toHaveCount(before + 1);
    await expect(historyRows(page).filter({ hasText: /filter/i }), 'exactly one filter state').toHaveCount(1);
    const edited = await readDocumentRaster(page);
    expect(await layerIds(page), 'the Background keeps its id and its place').toEqual([top, background]);
    await expect.poll(() => readWorkspaceDocumentSize(page, 'after Apply')).toEqual({ width: 32, height: 32 });

    const afterPsd = await exportPsd(page, path.join(exports, 'after.psd'));
    expectFrame(afterPsd, FRAME);
    expectLayerPixels(afterPsd.children![0]!, 'the Background, inverted in place', (x) => (x < 32 ? CYAN : YELLOW));
    expect(
      sameRaster(layerRaster(afterPsd.children![1]!), topLayer),
      'the other layer is byte for byte unchanged'
    ).toBe(true);
    expect(afterPsd.children![1]).toMatchObject({ left: psdTop!.left, top: psdTop!.top });
    const expectedFlattened = flatten(afterPsd);
    expect(sameRaster(edited, expectedFlattened), 'the canvas is the inverted Background under the layer').toBe(true);

    await getUndoButton(page).click();
    await expectRaster(page, original, 'undo restores the Background exactly');
    expect(await layerIds(page)).toEqual([top, background]);
    await getRedoButton(page).click();
    await expectRaster(page, edited, 'redo restores the edit exactly');
    expect(await layerIds(page)).toEqual([top, background]);
    await expect(historyRows(page).filter({ hasText: /filter/i })).toHaveCount(1);
    await expect.poll(() => readWorkspaceDocumentSize(page, 'after redo')).toEqual({ width: 32, height: 32 });

    // A genuinely locked raster layer is still refused, visibly, and records nothing.
    await selectLayerRow(page, top!, SHAPE_LOCK);
    await page.getByRole('button', { name: SHAPE_LOCK }).click();
    await expect(page.getByRole('button', { name: SHAPE_UNLOCK })).toBeVisible();
    const locked = await settledHistoryCount(page);
    await expect(galleryNotice(page)).toHaveAttribute('data-code', 'locked');
    await page.keyboard.press(`${MOD}+i`);
    await expect(footerStatus(page)).toHaveAttribute('data-code', 'locked');
    await expect(historyRows(page), 'the locked layer records nothing').toHaveCount(locked);
    await expectRaster(page, edited, 'the locked layer changes no pixel');

    // Reopen the saved PSD. Layer ids are per session, so it is compared by pixels; and the import
    // makes every layer an ordinary one (`loadPsd` sets `isBedrock: false`), so the Background flag
    // is not asserted after it either.
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-open-button').click();
    await acceptDiscardPromptIfPresent(page);
    await (await chooser).setFiles(path.join(exports, 'after.psd'));
    // Wait for the replacement itself. The reopened document has the same size, layer count and pixels
    // as the one it replaces, so those checks pass while the file is still being decoded, and a Save
    // started then is refused. The layer ids and the one-row History exist only once it is published.
    await expect(historyRows(page), 'the reopened document has replaced this one').toHaveCount(1);
    await expect.poll(() => layerIds(page)).not.toContain(background);
    await expect.poll(() => readWorkspaceDocumentSize(page, 'reopen')).toEqual({ width: 32, height: 32 });
    await expect(layerRows(page)).toHaveCount(2);
    await expectRaster(page, expectedFlattened, 'the reopened PSD shows the same flattened pixels');
    const reopened = await exportPsd(page, path.join(exports, 'reopened.psd'));
    expect(reopened).toMatchObject({ width: 32, height: 32 });
    for (const index of [0, 1]) {
      expect(
        sameRaster(frameWindow(reopened, index), frameWindow(afterPsd, index)),
        `the reopened layer ${index} has the saved pixels inside the frame`
      ).toBe(true);
    }
  });
});

test.describe('Raster command refusals say why', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  test('a locked layer: the lock reason in the panel, the footer and the menu, and no history', async ({
    page,
  }, testInfo) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openFixture(page, testInfo, PHOTO, PHOTO_SIZE);
    await drawRectangleLayer(page, { x1: 300, y1: 200, x2: 660, y2: 440 }, PHOTO_SIZE);
    await page.getByRole('button', { name: SHAPE_LOCK }).click();
    await expect(page.getByRole('button', { name: SHAPE_UNLOCK })).toBeVisible();
    const original = await readDocumentRaster(page);

    await openFilterGallery(page);
    const before = await settledHistoryCount(page);
    const apply = page.getByTestId('filter-gallery-apply');
    const lockedReason = 'cannot change a locked layer. Unlock it in the Layers panel first.';

    // Known before any click: the panel says why, and Apply is disabled with the same reason.
    await expect(galleryNotice(page)).toHaveAttribute('data-code', 'locked');
    await expect(galleryNotice(page)).toHaveText(`Filter Gallery ${lockedReason}`);
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(1);
    await expect(apply).toBeDisabled();
    await expect(apply).toHaveAttribute('title', `Filter Gallery ${lockedReason}`);
    await expectRaster(page, original, 'the refused filter is not previewed');
    await expect(historyRows(page), 'the refused filter records nothing').toHaveCount(before);

    // Ctrl+I has no panel, so the reason goes to the footer, which keeps its height for it.
    await expect(footerStatus(page)).toHaveCount(0);
    const footerHeight = (await page.locator('footer[data-chrome="footer"]').boundingBox())?.height;
    await page.keyboard.press(`${MOD}+i`);
    await expect(footerStatus(page)).toHaveAttribute('data-code', 'locked');
    expect((await page.locator('footer[data-chrome="footer"]').boundingBox())?.height, 'no layout shift').toBe(
      footerHeight
    );
    await expect(footerStatus(page)).toHaveText(`Invert ${lockedReason}`);
    await expect(historyRows(page), 'the refused Ctrl+I records nothing').toHaveCount(before);
    await expectRaster(page, original, 'the refused Ctrl+I changes no pixel');

    // The menu item is disabled and names the same reason.
    await expectInvertMenuItem(page, `Invert ${lockedReason}`);

    // Unlocking retires the reasons.
    await page.getByRole('button', { name: SHAPE_UNLOCK }).click();
    await expect(galleryNotice(page)).toHaveCount(0);
    await expect(footerStatus(page), 'the footer reason retires once the document moves on').toHaveCount(0);
    await expectInvertMenuItem(page, null);
  });

  test('a New Image above the pixel limit names the limit and the layer size', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-new-button').click();
    await expectNoDiscardPrompt(page);
    await expect(page.getByTestId('new-image-dialog')).toBeVisible();
    await page.getByTestId('new-image-width-input').fill('5001');
    await page.getByTestId('new-image-height-input').fill('5000');
    await page.getByTestId('new-image-dialog-submit-button').click();
    await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
    await expect(page.getByTestId('footer-dimensions')).toContainText('5001 × 5000 px');
    await openFilterGallery(page);
    const before = await settledHistoryCount(page);

    // The limit and the size, formatted with the page's own grouping separator. The limit applies
    // to the Background as to any layer.
    const limitText = /works on layers up to 25\D?000\D?000 pixels\. This layer has 25\D?005\D?000 pixels\./;
    await page.keyboard.press(`${MOD}+i`);
    await expect(footerStatus(page)).toHaveAttribute('data-code', 'over-pixel-limit');
    await expect(footerStatus(page)).toHaveText(new RegExp(`^Invert ${limitText.source}$`));

    await expect(galleryNotice(page)).toHaveAttribute('data-code', 'over-pixel-limit');
    await expect(galleryNotice(page)).toHaveText(new RegExp(`^Filter Gallery ${limitText.source}$`));
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(page.getByTestId('filter-gallery-apply')).toBeDisabled();
    await expect(historyRows(page), 'the refusals record nothing').toHaveCount(before);
  });
});

type Rgb = readonly [number, number, number];
const RED: Rgb = [255, 0, 0];
const BLUE: Rgb = [0, 0, 255];
const CYAN: Rgb = [0, 255, 255];
const YELLOW: Rgb = [255, 255, 0];

/** An opaque raster whose columns left of `split` are `left` and the rest `right`. */
function splitRaster(width: number, height: number, split: number, left: Rgb, right: Rgb): ImageDataResult {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set([...(x < split ? left : right), 255], (y * width + x) * 4);
  }
  return { width, height, data };
}

let psdCanvasReady = false;
function readPsdFile(bytes: Buffer): Psd {
  if (!psdCanvasReady) {
    // With `useImageData` only `createImageData` is used to read; ag-psd still asks for both.
    initializeCanvas(
      ((width: number, height: number) => ({ width, height }) as unknown as HTMLCanvasElement) as (
        width: number,
        height: number
      ) => HTMLCanvasElement,
      (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
        colorSpace: 'srgb' as const,
      })
    );
    psdCanvasReady = true;
  }
  return readPsd(new Uint8Array(bytes), { useImageData: true, skipCompositeImageData: false });
}

async function exportPsd(page: Page, target: string): Promise<Psd> {
  await openSaveDialog(page);
  await fillSaveDialog(page, path.basename(target, '.psd'), PSD_FORMAT.label);
  const download = await submitSaveDialogForDownload(page, PSD_FORMAT);
  await download.saveAs(target);
  await expect(page.getByTestId('save-dialog')).toHaveCount(0);
  return readPsdFile(await readFile(target));
}

/**
 * The PSD is the frame: its size is the frame's, and each layer's offset is relative to the frame's
 * origin. The Background keeps its whole 64x64 raster, so its offset is the origin negated.
 */
function expectFrame(psd: Psd, frame: { x: number; y: number; width: number; height: number }) {
  expect(psd).toMatchObject({ width: frame.width, height: frame.height });
  expect(psd.children).toHaveLength(2);
  expect(psd.children![0]).toMatchObject({ left: -frame.x, top: -frame.y, right: 64 - frame.x, bottom: 64 - frame.y });
}

function layerRaster(layer: PsdLayer): ImageDataResult {
  const image = layer.imageData;
  if (!image) throw new Error(`PSD layer "${layer.name}" has no pixels`);
  return { width: image.width, height: image.height, data: new Uint8ClampedArray(image.data) };
}

/** Every pixel of a 64x64 `layer` against `expected(x, y)`, opaque. */
function expectLayerPixels(layer: PsdLayer, label: string, expected: (x: number, y: number) => Rgb) {
  const raster = layerRaster(layer);
  expect([raster.width, raster.height], label).toEqual([64, 64]);
  const mismatches: string[] = [];
  for (let y = 0; y < raster.height; y += 1) {
    for (let x = 0; x < raster.width; x += 1) {
      const index = (y * raster.width + x) * 4;
      const want = [...expected(x, y), 255];
      const have = [...raster.data.subarray(index, index + 4)];
      if (have.some((value, channel) => value !== want[channel]) && mismatches.length < 5) {
        mismatches.push(`(${x}, ${y}) ${have} != ${want}`);
      }
    }
  }
  expect(mismatches, label).toEqual([]);
}

/** Layer `index`'s pixels inside the PSD's frame, transparent where the layer does not reach. */
function frameWindow(psd: Psd, index: number): ImageDataResult {
  const layer = psd.children![index]!;
  const raster = layerRaster(layer);
  const { width, height } = psd;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const lx = x - (layer.left ?? 0);
      const ly = y - (layer.top ?? 0);
      if (lx < 0 || ly < 0 || lx >= raster.width || ly >= raster.height) continue;
      const from = (ly * raster.width + lx) * 4;
      data.set(raster.data.subarray(from, from + 4), (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

/**
 * The frame's flattened pixels from the PSD's two layers: the top layer where it is opaque, the
 * Background where the top layer is absent. Where the top layer is partly transparent, its edge,
 * the PSD's own composite is used; the app draws that with the same canvas operations as the
 * workspace, and the per-layer checks above already pin both layers there.
 */
function flatten(psd: Psd): ImageDataResult {
  const background = frameWindow(psd, 0);
  const top = frameWindow(psd, 1);
  const composite = psd.imageData!;
  const data = new Uint8ClampedArray(psd.width * psd.height * 4);
  for (let index = 0; index < data.length; index += 4) {
    const alpha = top.data[index + 3]!;
    const source = alpha === 255 ? top.data : alpha === 0 ? background.data : composite.data;
    data.set(source.subarray(index, index + 4), index);
  }
  return { width: psd.width, height: psd.height, data };
}
