import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import {
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
  type ExportFormat,
} from './export/helpers';
import { drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * Two photos through the REAL second-photo admission (PEWORK-1432).
 *
 * WHAT IS REAL. The editor, both file choosers, the browser's PNG decode, `reserveSecondPhotoOpen`,
 * `installSecondPhotoDecodeEvidence`, the workspace ledger class, Save and the downloaded bytes.
 *
 * WHAT THE TEST SUPPLIES, because application startup supplies none of it: the feature flag (one build-time constant,
 * changed in the served module's `import.meta.env`), the ledger with its budget and export policy, and, in the second
 * case, an evidence record wrapped around the repository's receipts. That record is a probe written here, not a
 * review; the gate refuses it, and which check refuses it first is not what these tests pin.
 *
 * WHAT THIS DOES NOT COVER. No second photo opens here. Admission needs reviewed `browser-measurement` receipts that
 * claim a browser peak and cover the editor's own phases, and the repository has none, so the A/B isolation, export
 * and close/reopen journeys cannot run without inventing one. These tests hold the state that exists: the real gate
 * refuses B, and A keeps its pixels, history and export. `second-photo-open-workflow.spec.ts` opens a second photo,
 * but with a replaced admission module.
 */

const SIZE = 64;
const LEDGER_BUDGET_BYTES = 8 * 1024 * 1024;
const PNG_EXPORT: ExportFormat = { label: 'PNG', extension: '.png', verification: 'browser-pixels' };
const RECEIPT_DIRECTORY = '../docs/evidence/pework-319/2026-12-22-blob-url';
const RECEIPT_FILES = ['256-flat-compressed.json', '256-flat-stored.json', '1024-noise-compressed.json'];

type Rgba = readonly [number, number, number, number];
type Photo = Readonly<{ left: Rgba; right: Rgba }>;

const PHOTO_A: Photo = { left: [23, 167, 71, 255], right: [179, 61, 137, 255] };
const PHOTO_B: Photo = { left: [211, 99, 5, 255], right: [8, 142, 230, 255] };
const TRANSPARENT: Rgba = [0, 0, 0, 0];
/** The bottom rows of both photos are transparent: the control for alpha in the canvas and in the export. */
const TRANSPARENT_FROM_Y = 56;
/** The brush blends a little of the photo into the stroke's core, so the core is matched within this per channel. */
const STROKE_CORE_DISTANCE = 40;
const STROKE = { hex: '#ff0000', rgba: [255, 0, 0, 255] as Rgba, fromX: 40, toX: 58, y: 20 };

/** The photo's raster, from its construction parameters and never from the app. */
function photoPixels(photo: Photo): number[] {
  return Array.from({ length: SIZE * SIZE }, (_, index) => {
    if (Math.floor(index / SIZE) >= TRANSPARENT_FROM_Y) return TRANSPARENT;
    return index % SIZE < SIZE / 2 ? photo.left : photo.right;
  }).flat();
}

async function writePhoto(testInfo: TestInfo, folder: string, photo: Photo): Promise<string> {
  const filePath = testInfo.outputPath(folder, 'photo.png');
  await mkdir(path.dirname(filePath), { recursive: true });
  await sharp(Buffer.from(photoPixels(photo)), { raw: { width: SIZE, height: SIZE, channels: 4 } })
    .png()
    .toFile(filePath);
  return filePath;
}

const pixelAt = (pixels: readonly number[], x: number, y: number) =>
  pixels.slice((y * SIZE + x) * 4, (y * SIZE + x) * 4 + 4);

/** `identical`, or where and how the two rasters first differ. */
function difference(actual: readonly number[], expected: readonly number[]): string {
  if (actual.length !== expected.length) return `${actual.length} bytes, expected ${expected.length}`;
  const at = actual.findIndex((value, index) => value !== expected[index]);
  if (at === -1) return 'identical';
  const [x, y] = [Math.floor(at / 4) % SIZE, Math.floor(at / 4 / SIZE)];
  return `(${x}, ${y}) is ${pixelAt(actual, x, y).join()}, expected ${pixelAt(expected, x, y).join()}`;
}

async function canvasPixels(page: Page): Promise<number[]> {
  return getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    return Array.from(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data);
  });
}

async function expectCanvas(page: Page, expected: readonly number[], message: string): Promise<void> {
  await expect.poll(async () => difference(await canvasPixels(page), expected), { message }).toBe('identical');
}

const strokeCoreDistance = (pixels: readonly number[]) =>
  Math.max(...pixelAt(pixels, 49, STROKE.y).map((value, channel) => Math.abs(value - STROKE.rgba[channel])));

/** Rows and columns within this of the stroke may differ from the file; the brush and its soft edge stay inside. */
const STROKE_REACH = 10;

/** Photo A with its stroke: the stroke's core is painted, and every pixel away from the stroke is the file's own. */
function expectStrokedA(pixels: readonly number[]): void {
  expect(strokeCoreDistance(pixels), 'the core of the stroke').toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
  const file = photoPixels(PHOTO_A);
  const awayFromStroke = pixels.map((value, index) => {
    const x = Math.floor(index / 4) % SIZE;
    const y = Math.floor(index / 4 / SIZE);
    const near = x >= STROKE.fromX - STROKE_REACH && Math.abs(y - STROKE.y) <= STROKE_REACH;
    return near ? file[index] : value;
  });
  expect(difference(awayFromStroke, file), 'every pixel away from the stroke').toBe('identical');
}

async function enableSecondPhotoFlag(page: Page): Promise<void> {
  await page.route('**/src/contexts/second-photo-open-admission.ts*', async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const body = source.replace('import.meta.env = {', 'import.meta.env = {"VITE_ENABLE_SECOND_PHOTO_OPEN": "true", ');
    if (body === source) throw new Error('The served admission module has no import.meta.env to set the flag in');
    await route.fulfill({ response, body });
  });
}

async function installWorkspaceLedger(page: Page): Promise<void> {
  await page.evaluate(async (bytes) => {
    const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
    const { setExportMemoryPolicy } = await load('/src/contexts/export-memory-gate.ts');
    const { WorkspaceMemoryLedger } = await load('/src/engine/memory/architecture-workspace-memory-ledger.ts');
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(bytes),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
  }, LEDGER_BUDGET_BYTES);
}

/**
 * Installs the repository's own PEWORK-319 receipts, unaltered, with an unreviewed probe record, so that Add Photo
 * reaches the gate with a real file.
 */
async function installMeasuredReceipts(page: Page, testInfo: TestInfo): Promise<void> {
  const receipts = await Promise.all(
    RECEIPT_FILES.map(async (name) =>
      JSON.parse(await readFile(path.join(testInfo.config.rootDir, RECEIPT_DIRECTORY, name), 'utf8'))
    )
  );
  const browserVersion = page.context().browser()!.version();
  await page.evaluate(
    async ({ measured, version }) => {
      const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
      const { installSecondPhotoDecodeEvidence } = await load('/src/contexts/second-photo-open-admission.ts');
      const { profileDigest, receiptDigest, QUALIFICATION_SCHEMA } = await load(
        '/src/engine/memory/decode-profile-qualification.ts'
      );
      const { browser, ...environment } = measured[0].environment;
      const runtime = { browserName: browser.name, browserVersion: browser.version, ...environment };
      const phases = measured[0].phases.map((phase: { name: string }) => phase.name);
      const measurementRef = measured
        .map((receipt: { provenance: { runId: string } }) => receipt.provenance.runId)
        .join(' ');
      const profile = {
        format: 'png',
        qualification: 'measured',
        measurementRef,
        phases,
        terms: [
          {
            name: 'raster',
            kind: 'retained',
            perPixel: 4,
            perEncodedByte: 0,
            fixed: 0,
            fromPhase: 0,
            toPhase: phases.length - 1,
          },
        ],
      };
      const evidence = {
        profile,
        receipts: measured,
        devicePixelRatio: window.devicePixelRatio,
        qualification: {
          schema: QUALIFICATION_SCHEMA,
          profileDigest: profileDigest(profile),
          measurementRef,
          receiptDigests: measured.map(receiptDigest),
          runtime,
          envelope: {
            format: 'png',
            maxWidth: 1024,
            maxHeight: 1024,
            minPixels: 256 * 256,
            maxPixels: 1024 * 1024,
            minEncodedBytes: 858,
            maxEncodedBytes: 4196676,
            animated: false,
          },
          requiredPhases: phases,
          requiredMetrics: [{ name: 'process-rss-sampled', scope: 'process' }],
          minRepetitions: 3,
          minDistinctFixtures: 3,
          claimsUpperBound: false,
          review: { reviewer: 'none (test probe)', reviewedAt: '2026-12-25T00:00:00.000Z' },
        },
      };
      installSecondPhotoDecodeEvidence(evidence, () => ({
        ...runtime,
        browserVersion: version,
        build: 'the checkout under test',
      }));
    },
    { measured: receipts, version: browserVersion }
  );
}

async function openPhotoA(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooser).setFiles(filePath);
  // Size first, which is cheap. Until A is adopted the canvas is still the 800x600 startup one, and reading
  // all of its pixels can outlast the poll on a loaded machine.
  await expect
    .poll(
      () =>
        getWorkspaceCanvas(page).evaluate((element) => {
          const { width, height } = element as HTMLCanvasElement;
          return { width, height };
        }),
      { message: 'the canvas takes the size of A' }
    )
    .toEqual({ width: SIZE, height: SIZE });
  await expectCanvas(page, photoPixels(PHOTO_A), 'A opens with exactly the pixels of its file');
  await expect(getUndoButton(page)).toBeDisabled();
}

/** Draws A's stroke, waits for its painted core, and returns the edited raster. */
async function strokeA(page: Page): Promise<number[]> {
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, STROKE.hex, true);
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The canvas has no bounding box');
  const { fromX, toX, y } = STROKE;
  await drawLineFromDocument(page, box, fromX, y, toX, y, { steps: 12 }, { width: SIZE, height: SIZE });
  await expect(getUndoButton(page)).toBeEnabled();
  // Undo and Redo repaint from History, so what follows is the committed stroke and not its live preview.
  await getUndoButton(page).click();
  await expectCanvas(page, photoPixels(PHOTO_A), 'Undo restores the file');
  await getRedoButton(page).click();
  await expect
    .poll(async () => strokeCoreDistance(await canvasPixels(page)), { message: 'Redo paints the stroke' })
    .toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
  const edited = await canvasPixels(page);
  expectStrokedA(edited);
  return edited;
}

/** Saves through the dialog and decodes the downloaded file outside the browser. */
async function exportPng(page: Page, testInfo: TestInfo, name: string): Promise<number[]> {
  await openSaveDialog(page);
  await fillSaveDialog(page, name, PNG_EXPORT.label);
  const download = await submitSaveDialogForDownload(page, PNG_EXPORT);
  expect(download.suggestedFilename()).toBe(`${name}.png`);
  const savedPath = testInfo.outputPath(`${name}.png`);
  await download.saveAs(savedPath);
  const bytes = await readFile(savedPath);
  expect(bytes.subarray(0, 8).toString('hex'), 'the PNG signature').toBe('89504e470d0a1a0a');
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: SIZE, height: SIZE, channels: 4 });
  return Array.from(data);
}

test.describe('two photos through the real second-photo admission', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await enableSecondPhotoFlag(page);
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await installWorkspaceLedger(page);
  });

  test('without decoder evidence Add Photo stays disabled, and says why', async ({ page }, testInfo) => {
    await openPhotoA(page, await writePhoto(testInfo, 'a', PHOTO_A));
    await page.getByTestId('header-file-menu-button').click();
    const addPhoto = page.getByTestId('header-file-add-photo-button');
    await expect(addPhoto).toBeDisabled();
    await expect(addPhoto).toHaveAttribute('title', /unavailable until a reviewed browser memory profile/);
  });

  test('the repository receipts do not admit B, and A keeps its pixels, history and export', async ({
    page,
  }, testInfo) => {
    const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
    const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
    await installMeasuredReceipts(page, testInfo);
    await openPhotoA(page, pathA);
    const editedA = await strokeA(page);

    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-add-photo-button').click();
    await (await chooser).setFiles(pathB);
    await expect(page.getByRole('status')).toContainText('Second-photo opening is disabled');
    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expectCanvas(page, editedA, 'the refused photo leaves A as edited');

    const exportedEdit = await exportPng(page, testInfo, 'a-edited');
    expectStrokedA(exportedEdit);
    expect(difference(exportedEdit, editedA)).toBe('identical');

    await getUndoButton(page).click();
    await expectCanvas(page, photoPixels(PHOTO_A), 'Undo after the refusal and the export restores A');
    await expect(getUndoButton(page)).toBeDisabled();
    expect(difference(await exportPng(page, testInfo, 'a-undone'), photoPixels(PHOTO_A))).toBe('identical');

    await getRedoButton(page).click();
    await expectCanvas(page, editedA, 'Redo brings the edit back');
  });
});
