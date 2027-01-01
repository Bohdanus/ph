import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { getWorkspaceCanvas, loadImageData, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { fillSaveDialog, prepareExportDownloadDirectory, submitSaveDialogForDownload } from './export/helpers';
import {
  filterProcessorRuns,
  installFilterProcessorProbe,
  measureInputToPaintWhenGone,
} from './helpers/filter-processor-probe';
import { getRedoButton, getUndoButton, newestOf } from './helpers/history-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { sampleDocumentPoint } from './helpers/document-sampling';

/**
 * PEWORK-265: Filter Gallery Apply commits the preview its draft owns instead of running the
 * processor again.
 *
 * The page's `filter` processor is wrapped by a test-only probe (`helpers/filter-processor-probe.ts`)
 * that counts every run, from the preview, the Apply, and a history replay alike. A photo-sized
 * Background is opened (4000 x 3000 = 12 MP by default; `PH_APPLY_REUSE_SIZES=4,12,16` runs more
 * sizes and prints a line per Apply), a Filter Gallery Invert is previewed, and Apply is clicked:
 *
 * - the probe's count does not move at Apply (it moved once, at the preview) and History gains one
 *   state, the filter;
 * - the document bytes after Apply, read back from a PNG export at the document's own size, are the
 *   photo inverted, written out independently here (255 - c per colour channel, from the bytes this
 *   spec generated) and not from the app;
 * - one undo returns the photo's own bytes exactly, and one redo replays the stored args through the
 *   processor (the count moves by one) to the same committed bytes.
 *
 * A second test is the other half of the rule: an Apply that is still authorized but whose preview
 * cannot be reused, here because a selection appeared after the preview, computes exactly once and
 * still commits one state.
 */

const MOD = 'Control';
const SIZES: Record<string, { width: number; height: number }> = {
  '4': { width: 2400, height: 1700 },
  '12': { width: 4000, height: 3000 },
  '16': { width: 4000, height: 4000 },
};
const PNG = { label: 'PNG', extension: '.png', verification: 'browser-pixels' } as const;
const EXPORT_TIMEOUT_MS = 180_000;
/** The Filter Gallery's stack entries: present while a draft is showing, gone once Apply has committed it. */
const ENTRY = '[data-testid="filter-gallery-entry"]';

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });

/** A deterministic, position-dependent RGB photo: no two neighbouring bytes follow one pattern. */
function photoRgb(width: number, height: number): Buffer {
  const rgb = Buffer.alloc(width * height * 3);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      rgb[offset++] = (x * 7 + y * 3) & 255;
      rgb[offset++] = ((x * 5) ^ (y * 11)) & 255;
      rgb[offset++] = ((x + y * 13) ^ ((x * y) >> 6)) & 255;
    }
  }
  return rgb;
}

/** RGBA8 bytes of `rgb`, opaque, each colour channel optionally inverted (255 - c), alpha 255. */
function rgbaOf(rgb: Buffer, invert: boolean): Buffer {
  const rgba = Buffer.alloc((rgb.length / 3) * 4);
  for (let source = 0, target = 0; source < rgb.length; source += 3, target += 4) {
    rgba[target] = invert ? 255 - rgb[source]! : rgb[source]!;
    rgba[target + 1] = invert ? 255 - rgb[source + 1]! : rgb[source + 1]!;
    rgba[target + 2] = invert ? 255 - rgb[source + 2]! : rgb[source + 2]!;
    rgba[target + 3] = 255;
  }
  return rgba;
}

/** The first byte at which two buffers differ, or -1; the failure message names it instead of dumping 48 MB. */
function firstDifference(actual: Uint8ClampedArray, expected: Buffer): number {
  if (actual.length !== expected.length) return Math.min(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) if (actual[i] !== expected[i]) return i;
  return -1;
}

async function writePhoto(testInfo: TestInfo, size: { width: number; height: number }) {
  const rgb = photoRgb(size.width, size.height);
  const file = path.join(testInfo.outputDir, `photo-${size.width}x${size.height}.png`);
  await sharp(rgb, { raw: { width: size.width, height: size.height, channels: 3 } })
    .png({ compressionLevel: 1 })
    .toFile(file);
  return { file, rgb };
}

async function openPhoto(page: Page, file: string, size: { width: number; height: number }) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles(file);
  await expect.poll(() => readWorkspaceDocumentSize(page, 'photo open'), { timeout: 120_000 }).toEqual(size);
  await expect(page.getByTestId('layer-row')).toHaveCount(1);
}

async function openFilterGallery(page: Page) {
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-filter-gallery-button').click();
  await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
}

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
      { message: 'the History panel settles', intervals: [750], timeout: 30_000 }
    )
    .toBe(true);
  return previous;
}

/** Exports the document as a PNG at its own size and returns its RGBA bytes. */
async function exportDocument(page: Page, name: string, size: { width: number; height: number }) {
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-save-button').click();
  await expect(page.getByTestId('save-dialog')).toBeVisible();
  await fillSaveDialog(page, name, PNG.label);
  const download = await submitSaveDialogForDownload(page, PNG, { timeoutMs: EXPORT_TIMEOUT_MS });
  const image = await loadImageData(await readFile((await download.path())!));
  expect({ width: image.width, height: image.height }, 'the export is the document at its own size').toEqual(size);
  return image.data;
}

function expectBytes(actual: Uint8ClampedArray, expected: Buffer, message: string) {
  const at = firstDifference(actual, expected);
  expect(at, `${message}${at >= 0 ? ` (first differing byte ${at}: ${actual[at]} vs ${expected[at]})` : ''}`).toBe(-1);
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

const requested = (process.env.PH_APPLY_REUSE_SIZES ?? '12').split(',').filter((label) => SIZES[label]);

test.describe('Filter Gallery Apply publishes the preview it shows', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 8 });

  for (const label of requested) {
    const size = SIZES[label]!;
    test(`a ${size.width} x ${size.height} photo: 0 processor calls at Apply, one state, exact bytes through undo and redo`, async ({
      page,
    }, testInfo) => {
      await prepareExportDownloadDirectory(testInfo);
      const { file, rgb } = await writePhoto(testInfo, size);
      const original = rgbaOf(rgb, false);
      const inverted = rgbaOf(rgb, true);
      await openPhoto(page, file, size);
      await installFilterProcessorProbe(page);
      await openFilterGallery(page);
      const before = await settledHistoryCount(page);

      // The preview runs the processor once.
      await page.getByTestId('filter-gallery-add-adjustment.invert').click();
      await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(1);
      await expect.poll(() => filterProcessorRuns(page), { message: 'the preview ran the processor' }).toBe(1);

      // Apply: the same preview, committed. No second run, and one state.
      const applyMs = await measureInputToPaintWhenGone(page, ENTRY, () =>
        page.getByTestId('filter-gallery-apply').click()
      );
      await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
      await expect(historyRows(page), 'Apply records exactly one history state').toHaveCount(before + 1);
      await expect(newestOf(historyRows(page)), 'and that state is the filter').toContainText('filter');
      expect(
        await filterProcessorRuns(page),
        `Apply made no processor call (input to paint ${applyMs.toFixed(0)} ms)`
      ).toBe(1);
      const applyMeasurements = [applyMs];

      const applied = await exportDocument(page, 'applied', size);
      expectBytes(applied, inverted, 'Apply committed the photo inverted, byte for byte');
      expect(await filterProcessorRuns(page), 'exporting ran no processor either').toBe(1);

      // Undo returns the photo's own bytes; redo replays the stored args to the committed bytes.
      await getUndoButton(page).click();
      await expect(getRedoButton(page)).toBeEnabled();
      const undone = await exportDocument(page, 'undone', size);
      expectBytes(undone, original, 'undo returned the photo’s own bytes');
      await getRedoButton(page).click();
      await expect
        .poll(() => filterProcessorRuns(page), { message: 'redo replays the stored args through the processor' })
        .toBeGreaterThanOrEqual(2);
      const redone = await exportDocument(page, 'redone', size);
      expectBytes(redone, inverted, 'redo reproduced the committed bytes');
      await expect(historyRows(page), 'undo and redo add no states').toHaveCount(before + 1);

      // The same again, timed: undo, preview, Apply. The count moves once per preview and never at Apply.
      for (let run = 0; run < 3; run++) {
        await getUndoButton(page).click();
        await expect(getRedoButton(page)).toBeEnabled();
        const runsBefore = await filterProcessorRuns(page);
        await page.getByTestId('filter-gallery-add-adjustment.invert').click();
        await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(1);
        await expect
          .poll(() => filterProcessorRuns(page), { message: 'the preview ran the processor once' })
          .toBe(runsBefore + 1);
        const ms = await measureInputToPaintWhenGone(page, ENTRY, () =>
          page.getByTestId('filter-gallery-apply').click()
        );
        await expect(historyRows(page), 'Apply records exactly one history state').toHaveCount(before + 1);
        expect(await filterProcessorRuns(page), 'Apply made no processor call').toBe(runsBefore + 1);
        applyMeasurements.push(ms);
      }

      const summary = `${size.width}x${size.height}: Apply input to paint ${median(applyMeasurements).toFixed(0)} ms median of ${applyMeasurements.length} (${applyMeasurements.map((ms) => ms.toFixed(0)).join(', ')}), processor calls at Apply 0`;
      testInfo.annotations.push({ type: 'apply-reuse', description: summary });
      console.log(`[apply-reuse] ${summary}`);
      await writeFile(testInfo.outputPath('apply-reuse.txt'), `${summary}\n`);
    });
  }

  test('an Apply whose preview cannot be reused computes once and still commits one state', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    // The white backing is copied to an ordinary layer, as the Invert spec does.
    await page.keyboard.press('m');
    await page.keyboard.press(`${MOD}+a`);
    await waitForCommittedAnts(page, 'Ctrl+A selects the whole 800x600 document');
    await page.keyboard.press(`${MOD}+j`);
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    await page.keyboard.press(`${MOD}+d`);
    await installFilterProcessorProbe(page);
    await openFilterGallery(page);
    const before = await settledHistoryCount(page);

    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect.poll(() => filterProcessorRuns(page), { message: 'the preview ran' }).toBe(1);
    const level = async () => {
      const colour = await sampleDocumentPoint(page, 400, 300);
      return colour ? [colour.red, colour.green, colour.blue] : null;
    };
    await expect.poll(level, { message: 'the preview shows the inverted layer' }).toEqual([0, 0, 0]);

    // A selection that appears after the preview changes what Apply would store (and Select All is a
    // history state of its own), so the preview is no longer what Apply commits: it is not published.
    await page.keyboard.press(`${MOD}+a`);
    await expect(historyRows(page), 'Select All records its own state').toHaveCount(before + 1);
    await expect(page.getByTestId('filter-gallery-entry'), 'the draft keeps showing').toHaveCount(1);
    await page.getByTestId('filter-gallery-apply').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
    await expect(historyRows(page), 'Apply records exactly one state of its own').toHaveCount(before + 2);
    await expect(newestOf(historyRows(page))).toContainText('filter');
    expect(await filterProcessorRuns(page), 'a valid Apply with nothing to reuse computes exactly once').toBe(2);
    await expect.poll(level, { message: 'the layer is inverted' }).toEqual([0, 0, 0]);
  });
});
