import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { execFileSync } from 'node:child_process';
import { writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { getUndoButton, getRedoButton } from './helpers/history-helpers';
import { acceptDiscardPromptIfPresent } from './helpers/discard-prompt';
import { clickToolButton } from './helpers/toolbar-helpers';
import { fillSaveDialog, openSaveDialog, submitSaveDialogForDownload } from './export/helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import {
  PHOTO_SOURCE_SHA256,
  photoPoints,
  makePhoto,
  referenceSamples,
  samplesWithin,
  invertSamples,
  sha256,
} from './helpers/photo-lifecycle';
import { PHOTO_STAGE_ENV, PHOTO_SIZES, photoStage, type PhotoSize, type PhotoStage } from './global-setup/photo-stage';

const stage = photoStage(process.env[PHOTO_STAGE_ENV]);
const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
const layerRows = (page: Page) => page.getByTestId('layer-row');
const PNG = { label: 'PNG', extension: '.png', verification: 'browser-pixels' } as const;

async function openPhoto(page: Page, file: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await acceptDiscardPromptIfPresent(page);
  await (await chooser).setFiles(file);
}

async function sample(page: Page, size: PhotoSize): Promise<number[][]> {
  return getWorkspaceCanvas(page).evaluate(
    (node, { dimensions, points }) => {
      const canvas = node as HTMLCanvasElement;
      const context = canvas.getContext('2d');
      if (!context || !canvas.width || !canvas.height) throw new Error('Workspace canvas unavailable');
      return points.map(({ x, y }) => {
        const px = Math.min(canvas.width - 1, Math.floor(((x + 0.5) * canvas.width) / dimensions.width));
        const py = Math.min(canvas.height - 1, Math.floor(((y + 0.5) * canvas.height) / dimensions.height));
        return [...context.getImageData(px, py, 1, 1).data];
      });
    },
    { dimensions: size, points: photoPoints(size) }
  );
}

async function expectSamples(page: Page, size: PhotoSize, expected: number[][], tolerance: number, label: string) {
  await expect
    .poll(async () => samplesWithin(await sample(page, size), expected, tolerance), {
      message: label,
      timeout: DEFAULT_TEST_TIMEOUT_MS * 3,
      intervals: [500, 1000],
    })
    .toBe(true);
}

async function expectSize(page: Page, size: PhotoSize): Promise<void> {
  await expect
    .poll(() => readWorkspaceDocumentSize(page, 'photo lifecycle'), { timeout: DEFAULT_TEST_TIMEOUT_MS * 2 })
    .toEqual(size);
  await expect(page.getByTestId('footer-dimensions')).toContainText(size.width + ' \u00d7 ' + size.height + ' px');
}

async function exportPng(page: Page, target: string, size: PhotoSize, expected: number[][]): Promise<void> {
  await openSaveDialog(page);
  await fillSaveDialog(page, 'lifecycle', PNG.label);
  const download = await submitSaveDialogForDownload(page, PNG);
  await download.saveAs(target);
  const decoded = await referenceSamples(await readFile(target), size);
  expect(samplesWithin(decoded, expected, 3), 'export preserves sampled document pixels').toBe(true);
}

async function invert(page: Page, size: PhotoSize, before: number[][]): Promise<number[][]> {
  const count = await historyRows(page).count();
  await page.keyboard.press('ControlOrMeta+i');
  await expect(historyRows(page)).toHaveCount(count + 1, { timeout: DEFAULT_TEST_TIMEOUT_MS * 3 });
  const after = invertSamples(before);
  expect(samplesWithin(before, after, 3), 'fixture must distinguish inversion').toBe(false);
  await expectSamples(page, size, after, 3, 'inversion changes the sampled pixels');
  return after;
}

async function undoRedo(page: Page, size: PhotoSize, before: number[][], after: number[][]): Promise<void> {
  await getUndoButton(page).click();
  await expectSamples(page, size, before, 3, 'undo restores the prior pixels');
  await expect(getRedoButton(page)).toBeEnabled();
  await getRedoButton(page).click();
  await expectSamples(page, size, after, 3, 'redo restores the edited pixels');
}

async function setupPhoto(page: Page, info: TestInfo, size: PhotoSize) {
  const jpeg = await makePhoto(path.join(info.config.rootDir, 'fixtures/landscape-photo.jpg'), size);
  const metadata = await sharp(jpeg).metadata();
  expect([metadata.width, metadata.height]).toEqual([size.width, size.height]);
  expect(jpeg.length, 'generated JPEG stays reasonably small').toBeLessThan(15_000_000);
  const reference = await referenceSamples(jpeg, size);
  expect(new Set(reference.map((p) => p.slice(0, 3).join(','))).size, 'photo has varied content').toBeGreaterThan(5);
  const file = info.outputPath('source.jpg');
  await writeFile(file, jpeg);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await openPhoto(page, file);
  await expectSize(page, size);
  await expectSamples(page, size, reference, 20, 'import matches the independently decoded JPEG');
  await expect(getUndoButton(page)).toBeDisabled();
  const convert = page.getByTestId('layers-convert-background-button');
  await expect(convert).toBeVisible();
  await convert.click();
  await expect(convert).toHaveCount(0, { timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });
  await expectSamples(page, size, reference, 20, 'conversion preserves the photograph');
  const actual = await sample(page, size);
  return { actual, fixtureSha256: sha256(jpeg), bytes: jpeg.length };
}

async function reopen(page: Page, file: string, size: PhotoSize, expected: number[][]): Promise<void> {
  // Reload releases the current single-document session before opening the export.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await openPhoto(page, file);
  await expectSize(page, size);
  await expectSamples(page, size, expected, 3, 'reopened PNG preserves the exported pixels');
  await expect(getUndoButton(page)).toBeDisabled();
  await expect(getRedoButton(page)).toBeDisabled();
}

async function runCycles(page: Page, info: TestInfo, size: PhotoSize, mode: PhotoStage, before: number[][]) {
  let current = before;
  const operations: { cycle: number; historyRows: number; layers: number }[] = [];
  const cycles = mode === 'poc' ? 1 : 5;
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const prior = current;
    current = await invert(page, size, prior);
    await undoRedo(page, size, prior, current);
    if (mode === 'initial') {
      const count = await layerRows(page).count();
      await page.getByTestId('layers-new-layer-button').click();
      await expect(layerRows(page)).toHaveCount(count + 1);
      await clickToolButton(page, 'reposition');
      await page.getByRole('button', { name: 'Merge all' }).click();
      await expect(layerRows(page)).toHaveCount(1, { timeout: DEFAULT_TEST_TIMEOUT_MS * 3 });
      await expectSamples(page, size, current, 3, 'merge retains the photograph');
      await getUndoButton(page).click();
      await expect(layerRows(page)).toHaveCount(count + 1);
      await expectSamples(page, size, current, 3, 'undo merge restores the layers');
      await page.getByTestId('layers-new-layer-button').click();
      await expect(getRedoButton(page)).toBeDisabled();
      await expect(layerRows(page)).toHaveCount(count + 2);
      await page.getByRole('button', { name: 'Merge all' }).click();
      await expect(layerRows(page)).toHaveCount(1, { timeout: DEFAULT_TEST_TIMEOUT_MS * 3 });
      await expectSamples(page, size, current, 3, 'branched merge retains the photograph');
      const intermediate = info.outputPath('cycle-' + cycle + '.png');
      await exportPng(page, intermediate, size, current);
      // Keep failed exports for diagnosis; successful intermediate files are redundant.
      await rm(intermediate);
    }
    operations.push({ cycle, historyRows: await historyRows(page).count(), layers: await layerRows(page).count() });
  }
  return { current, operations };
}

async function checkNextDocument(page: Page, info: TestInfo): Promise<void> {
  const size = { width: 96, height: 72 };
  const jpeg = await makePhoto(path.join(info.config.rootDir, 'fixtures/landscape-photo.jpg'), size);
  const target = info.outputPath('next.jpg');
  await writeFile(target, jpeg);
  const expected = await referenceSamples(jpeg, size);
  await openPhoto(page, target);
  await expectSize(page, size);
  await expectSamples(page, size, expected, 20, 'the next document has its own pixels');
  await expect(getUndoButton(page)).toBeDisabled();
  await expect(getRedoButton(page)).toBeDisabled();
}

test.describe('Photo lifecycle qualification', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 15 });

  test('small control exercises the same import, history, export and reopen path', async ({ page }, info) => {
    const size = { width: 128, height: 96 };
    const fixture = await setupPhoto(page, info, size);
    const edited = await invert(page, size, fixture.actual);
    await undoRedo(page, size, fixture.actual, edited);
    const target = info.outputPath('control.png');
    await exportPng(page, target, size, edited);
    await reopen(page, target, size, edited);
    await checkNextDocument(page, info);
  });

  test('small layer control exercises repeated merges and history branches', async ({ page }, info) => {
    const size = { width: 128, height: 96 };
    const fixture = await setupPhoto(page, info, size);
    const { current, operations } = await runCycles(page, info, size, 'initial', fixture.actual);
    expect(operations).toHaveLength(5);
    const target = info.outputPath('control.png');
    await exportPng(page, target, size, current);
    await reopen(page, target, size, current);
    await checkNextDocument(page, info);
  });

  if (stage) {
    test(
      stage === 'poc' ? '12 MP single-document lifecycle' : '24 MP repeated layer and history lifecycle',
      async ({ page, browser }, info) => {
        const size = PHOTO_SIZES[stage];
        const fixture = await setupPhoto(page, info, size);
        const { current, operations } = await runCycles(page, info, size, stage, fixture.actual);
        const target = info.outputPath('export.png');
        await exportPng(page, target, size, current);
        await reopen(page, target, size, current);
        await checkNextDocument(page, info);
        const receipt = {
          stage,
          size,
          generatedJpegSha256: fixture.fixtureSha256,
          sourcePhotoSha256: PHOTO_SOURCE_SHA256,
          fixtureBytes: fixture.bytes,
          sourceSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: info.config.rootDir, encoding: 'utf8' }).trim(),
          sourceDirty: Boolean(
            execFileSync('git', ['status', '--porcelain'], { cwd: info.config.rootDir, encoding: 'utf8' }).trim()
          ),
          browser: browser.version(),
          platform: process.platform,
          operations,
          geometry: { samplePoints: photoPoints(size), invert: 'whole layer' },
          memoryQualification: 'uncapped; no aggregate peak asserted',
        };
        const receiptPath = info.outputPath('photo-lifecycle-receipt.json');
        await writeFile(receiptPath, JSON.stringify(receipt, null, 2));
        await info.attach('photo-lifecycle-receipt', { path: receiptPath, contentType: 'application/json' });
      }
    );
  }
});
