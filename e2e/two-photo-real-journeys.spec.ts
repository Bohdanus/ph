import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
 * WHAT IS REAL. The editor, both file choosers, the browser's PNG decode, `reserveSecondPhotoOpen`, the workspace
 * ledger class, the mounted document, switching, History, Close, Save and the downloaded bytes.
 *
 * WHAT THE TEST SUPPLIES, because application startup supplies none of it:
 * - the ledger with its budget and export policy;
 * - photo A's charge. File > Open charges nothing and Add Photo passes the gate no outgoing photo, so the harness
 *   reserves A's RGBA8 raster itself;
 * - for the journeys that open a second photo, the gate's test-only profile, which a development build accepts and a
 *   production build refuses. It is no decoder measurement and no production qualification;
 * - in the refusal cases instead, the feature flag (one build-time constant, changed in the served module's
 *   `import.meta.env`) and an evidence record wrapped around the repository's receipts. That record is a probe written
 *   here, not a review; the gate refuses it, and which check refuses it first is not what these tests pin.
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
type Stroke = Readonly<{ hex: string; rgba: Rgba; fromX: number; toX: number; y: number }>;
const STROKE_A: Stroke = { hex: '#ff0000', rgba: [255, 0, 0, 255], fromX: 40, toX: 58, y: 20 };
const STROKE_B: Stroke = { hex: '#00ff00', rgba: [0, 255, 0, 255], fromX: 6, toX: 24, y: 40 };
/** The third photo, opened after B is closed. */
const PHOTO_C: Photo = { left: [120, 40, 200, 255], right: [240, 210, 20, 255] };
const RASTER_BYTES = SIZE * SIZE * 4;
/** The four canvases staged for an added photo, at a display ratio of 1. */
const STAGED_BYTES = 4 * RASTER_BYTES;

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

const strokeCoreDistance = (pixels: readonly number[], stroke: Stroke) => {
  const middle = Math.round((stroke.fromX + stroke.toX) / 2);
  return Math.max(...pixelAt(pixels, middle, stroke.y).map((value, channel) => Math.abs(value - stroke.rgba[channel])));
};

/** Rows and columns within this of the stroke may differ from the file; the brush and its soft edge stay inside. */
const STROKE_REACH = 10;

/** A photo with its stroke: the core is painted, and every pixel away from the stroke is the file's own. */
function expectStroked(pixels: readonly number[], photo: Photo, stroke: Stroke): void {
  expect(strokeCoreDistance(pixels, stroke), 'the core of the stroke').toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
  const file = photoPixels(photo);
  const awayFromStroke = pixels.map((value, index) => {
    const x = Math.floor(index / 4) % SIZE;
    const y = Math.floor(index / 4 / SIZE);
    const near =
      x >= stroke.fromX - STROKE_REACH && x <= stroke.toX + STROKE_REACH && Math.abs(y - stroke.y) <= STROKE_REACH;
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

async function installWorkspaceLedger(page: Page, budgetBytes = LEDGER_BUDGET_BYTES): Promise<void> {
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
  }, budgetBytes);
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
        devicePixelRatio: window.devicePixelRatio,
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

const canvasSize = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((element) => {
    const { width, height } = element as HTMLCanvasElement;
    return { width, height };
  });

async function openFile(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooser).setFiles(filePath);
}

async function openPhotoA(page: Page, filePath: string): Promise<void> {
  await openFile(page, filePath);
  // Size first, which is cheap. Until A is adopted the canvas is still the 800x600 startup one, and reading
  // all of its pixels can outlast the poll on a loaded machine.
  await expect
    .poll(() => canvasSize(page), { message: 'the canvas takes the size of A' })
    .toEqual({ width: SIZE, height: SIZE });
  await expectCanvas(page, photoPixels(PHOTO_A), 'A opens with exactly the pixels of its file');
  await expect(getUndoButton(page)).toBeDisabled();
}

async function drawStroke(page: Page, stroke: Stroke, size: { width: number; height: number }): Promise<void> {
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, stroke.hex, true);
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The canvas has no bounding box');
  const { fromX, toX, y } = stroke;
  await drawLineFromDocument(page, box, fromX, y, toX, y, { steps: 12 }, size);
  await expect(getUndoButton(page)).toBeEnabled();
}

/** Draws on the live photo, checks exact Undo and Redo, and returns the edited raster. */
async function strokePhoto(page: Page, photo: Photo, stroke: Stroke): Promise<number[]> {
  await drawStroke(page, stroke, { width: SIZE, height: SIZE });
  // Undo and Redo repaint from History, so what follows is the committed stroke and not its live preview.
  await getUndoButton(page).click();
  await expectCanvas(page, photoPixels(photo), 'Undo restores the file');
  await expect(getUndoButton(page), 'the stroke is the one History entry').toBeDisabled();
  await getRedoButton(page).click();
  await expect
    .poll(async () => strokeCoreDistance(await canvasPixels(page), stroke), { message: 'Redo paints the stroke' })
    .toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
  await expect(getRedoButton(page)).toBeDisabled();
  const edited = await canvasPixels(page);
  expectStroked(edited, photo, stroke);
  return edited;
}

async function installTestOnlyProfile(page: Page, maxAxis = SIZE): Promise<void> {
  const installed = await page.evaluate(async (axis) => {
    const { installTestOnlySecondPhotoProfile } = await import(
      new URL('/src/contexts/second-photo-open-admission.ts', window.location.origin).href
    );
    return installTestOnlySecondPhotoProfile({
      kind: 'test-only',
      maxWidth: axis,
      maxHeight: axis,
      maxEncodedBytes: 1024 * 1024,
    });
  }, maxAxis);
  expect(installed, 'the development build takes the test-only profile').toBe(true);
}

/** Reserves bytes on the shared ledger and returns how to give them back. A negative count leaves that many free. */
async function holdLedgerBytes(page: Page, bytes: number): Promise<() => Promise<void>> {
  const handle = await page.evaluateHandle(async (wanted) => {
    const { getWorkspaceLedger } = await import(
      new URL('/src/contexts/open-admission-gate.ts', window.location.origin).href
    );
    const ledger = getWorkspaceLedger();
    const held = ledger.tryReserve(wanted > 0 ? wanted : ledger.snapshot().availableBytes + wanted);
    if (!held.ok) throw new Error('The ledger has no room for the harness reservation');
    return held.reservation as { fail(): void };
  }, bytes);
  return () => handle.evaluate((reservation) => reservation.fail());
}

const availableBytes = (page: Page): Promise<number> =>
  page.evaluate(async () => {
    const { getWorkspaceLedger } = await import(
      new URL('/src/contexts/open-admission-gate.ts', window.location.origin).href
    );
    return getWorkspaceLedger().snapshot().availableBytes as number;
  });

async function expectAvailable(page: Page, bytes: number, message: string): Promise<void> {
  await expect.poll(() => availableBytes(page), { message }).toBe(bytes);
}

/** Counts the calls that start a browser decode, from now on. */
async function countDecodes(page: Page): Promise<() => Promise<number>> {
  const counter = await page.evaluateHandle(() => {
    const calls = { count: 0 };
    const counted = <F extends (...args: never[]) => unknown>(original: F): F =>
      new Proxy(original, {
        apply(target, thisArg, args) {
          calls.count += 1;
          return Reflect.apply(target, thisArg, args);
        },
      });
    globalThis.createImageBitmap = counted(globalThis.createImageBitmap);
    URL.createObjectURL = counted(URL.createObjectURL);
    return calls;
  });
  return () => counter.evaluate((calls) => calls.count);
}

async function chooseAddPhoto(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-add-photo-button').click();
  await (await chooser).setFiles(filePath);
}

const tabs = (page: Page) => page.getByRole('tablist', { name: 'Open photos' }).getByRole('tab');

async function addSecondPhoto(page: Page, filePath: string): Promise<void> {
  await chooseAddPhoto(page, filePath);
  await expect(tabs(page)).toHaveCount(2);
  await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
}

/** Selects a photo and waits until the canvas is exactly the given raster. */
async function showPhoto(page: Page, index: number, expected: readonly number[], message: string): Promise<void> {
  await tabs(page).nth(index).click();
  await expect(tabs(page).nth(index)).toHaveAttribute('aria-selected', 'true');
  await expectCanvas(page, expected, message);
}

async function expectHistoryEnds(page: Page, undo: boolean, redo: boolean): Promise<void> {
  await expect(getUndoButton(page)).toBeEnabled({ enabled: undo });
  await expect(getRedoButton(page)).toBeEnabled({ enabled: redo });
}

/** The History panel's entries as it lists them, newest first; the current one carries its marker. */
const historyEntries = (page: Page) => page.getByTitle('Click to go back to this state');

/** A and B with the same file name from different folders, each opened and stroked; B is left live. */
async function openTwoStrokedPhotos(page: Page, testInfo: TestInfo): Promise<{ a: number[]; b: number[] }> {
  const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
  const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
  await openPhotoA(page, pathA);
  await holdLedgerBytes(page, RASTER_BYTES);
  const a = await strokePhoto(page, PHOTO_A, STROKE_A);
  await addSecondPhoto(page, pathB);
  await expectCanvas(page, photoPixels(PHOTO_B), 'B opens with exactly the pixels of its file');
  await expectHistoryEnds(page, false, false);
  const b = await strokePhoto(page, PHOTO_B, STROKE_B);
  return { a, b };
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
    const editedA = await strokePhoto(page, PHOTO_A, STROKE_A);

    await chooseAddPhoto(page, pathB);
    await expect(page.getByRole('status')).toContainText('Second-photo opening is disabled');
    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expectCanvas(page, editedA, 'the refused photo leaves A as edited');

    const exportedEdit = await exportPng(page, testInfo, 'a-edited');
    expectStroked(exportedEdit, PHOTO_A, STROKE_A);
    expect(difference(exportedEdit, editedA)).toBe('identical');

    await getUndoButton(page).click();
    await expectCanvas(page, photoPixels(PHOTO_A), 'Undo after the refusal and the export restores A');
    await expect(getUndoButton(page)).toBeDisabled();
    expect(difference(await exportPng(page, testInfo, 'a-undone'), photoPixels(PHOTO_A))).toBe('identical');

    await getRedoButton(page).click();
    await expectCanvas(page, editedA, 'Redo brings the edit back');
  });
});

test.describe('two photos opened through the test-only second-photo profile', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await installWorkspaceLedger(page);
    await installTestOnlyProfile(page);
  });

  test('A and B are edited apart, and switching, Undo and Redo keep each photo its own pixels and History', async ({
    page,
  }, testInfo) => {
    const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
    const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
    await openPhotoA(page, pathA);
    await holdLedgerBytes(page, RASTER_BYTES);
    const a = await strokePhoto(page, PHOTO_A, STROKE_A);
    const historyOfA = await historyEntries(page).allInnerTexts();
    expect(historyOfA, 'the opened photo and its stroke').toHaveLength(2);

    // One byte short of B's raster and staged canvases: refused before any decode, and A is as it was.
    const need = RASTER_BYTES + STAGED_BYTES;
    const release = await holdLedgerBytes(page, -(need - 1));
    const decodes = await countDecodes(page);
    await chooseAddPhoto(page, pathB);
    await expect(page.getByRole('status')).toContainText('not enough memory');
    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expectCanvas(page, a, 'the refused photo leaves A as edited');
    await expectHistoryEnds(page, true, false);
    expect(await decodes(), 'nothing was decoded for the refused photo').toBe(0);
    await expectAvailable(page, need - 1, 'the refusal holds nothing');
    await release();

    await addSecondPhoto(page, pathB);
    expect(await decodes(), 'the admitted photo is decoded by the browser').toBeGreaterThan(0);
    await expectCanvas(page, photoPixels(PHOTO_B), 'B opens with exactly the pixels of its file');
    await expectHistoryEnds(page, false, false);
    await expectAvailable(page, LEDGER_BUDGET_BYTES - 2 * RASTER_BYTES, 'A and the rasters of B stay charged');
    await expect(tabs(page).nth(0)).toHaveAccessibleName('photo.png (1) unsaved changes');
    await expect(tabs(page).nth(1)).toHaveAccessibleName('photo.png (2)');
    const b = await strokePhoto(page, PHOTO_B, STROKE_B);
    const historyOfB = await historyEntries(page).allInnerTexts();

    await showPhoto(page, 0, a, 'A comes back with its own stroke');
    await expect(historyEntries(page), 'A lists its own History').toHaveText(historyOfA, { useInnerText: true });
    await expectHistoryEnds(page, true, false);
    await getUndoButton(page).click();
    await expectCanvas(page, photoPixels(PHOTO_A), 'Undo on A restores the file of A');
    await expectHistoryEnds(page, false, true);

    await showPhoto(page, 1, b, 'B keeps its stroke while A is undone');
    await expect(historyEntries(page), 'B lists its own History').toHaveText(historyOfB, { useInnerText: true });
    await expectHistoryEnds(page, true, false);
    await getUndoButton(page).click();
    await expectCanvas(page, photoPixels(PHOTO_B), 'Undo on B restores the file of B');

    await showPhoto(page, 0, photoPixels(PHOTO_A), 'A is still undone');
    await expectHistoryEnds(page, false, true);
    await getRedoButton(page).click();
    await expectCanvas(page, a, 'Redo on A restores the stroke of A');

    await showPhoto(page, 1, photoPixels(PHOTO_B), 'B is still undone');
    await expectHistoryEnds(page, false, true);
    await getRedoButton(page).click();
    await expectCanvas(page, b, 'Redo on B restores the stroke of B');
  });

  test('Save writes the live photo its own pixels and leaves the other one unsaved and untouched', async ({
    page,
  }, testInfo) => {
    const { a, b } = await openTwoStrokedPhotos(page, testInfo);
    const fileA = photoPixels(PHOTO_A);
    const fileB = photoPixels(PHOTO_B);

    const savedB = await exportPng(page, testInfo, 'saved-b');
    expect(difference(savedB, b), 'the download of B is B').toBe('identical');
    expectStroked(savedB, PHOTO_B, STROKE_B);
    await expect(tabs(page).nth(1)).toHaveAccessibleName('saved-b');
    await expect(tabs(page).nth(0)).toHaveAccessibleName('photo.png unsaved changes');

    await showPhoto(page, 0, a, 'saving B leaves A as edited');
    await expectHistoryEnds(page, true, false);
    const savedA = await exportPng(page, testInfo, 'saved-a');
    expect(difference(savedA, a), 'the download of A is A').toBe('identical');
    expectStroked(savedA, PHOTO_A, STROKE_A);
    await expect(tabs(page).nth(0)).toHaveAccessibleName('saved-a');
    await expect(tabs(page).nth(1)).toHaveAccessibleName('saved-b');

    await getUndoButton(page).click();
    await expectCanvas(page, fileA, 'Undo after the saves restores the file of A');
    await expect(tabs(page).nth(0)).toHaveAccessibleName('saved-a unsaved changes');
    await expect(tabs(page).nth(1)).toHaveAccessibleName('saved-b');
    expect(difference(await exportPng(page, testInfo, 'a-undone'), fileA)).toBe('identical');

    await showPhoto(page, 1, b, 'B keeps its saved edit');
    await expectHistoryEnds(page, true, false);
    await getUndoButton(page).click();
    await expectCanvas(page, fileB, 'Undo on B restores the file of B');
    expect(difference(await exportPng(page, testInfo, 'b-undone'), fileB)).toBe('identical');
    await getRedoButton(page).click();
    await expectCanvas(page, b, 'Redo on B restores its edit');
    expect(difference(await exportPng(page, testInfo, 'b-redone'), b)).toBe('identical');

    await showPhoto(page, 0, fileA, 'A is still undone');
    await getRedoButton(page).click();
    await expectCanvas(page, a, 'Redo on A restores its edit');
  });

  test('closing the live photo keeps the other one whole, and a third photo opens as itself', async ({
    page,
  }, testInfo) => {
    const { a, b } = await openTwoStrokedPhotos(page, testInfo);
    const pathC = await writePhoto(testInfo, 'c', PHOTO_C);

    await tabs(page).nth(1).hover(); // The close button takes the pointer only while its photo is hovered.
    await page.getByRole('button', { name: 'Close photo.png (2) and discard unsaved changes' }).click();

    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expectCanvas(page, a, 'A is shown with its own stroke');
    await expectHistoryEnds(page, true, false);
    await expectAvailable(page, LEDGER_BUDGET_BYTES - RASTER_BYTES, 'closing B gives its charge back');
    expect(difference(await exportPng(page, testInfo, 'survivor'), a)).toBe('identical');
    await getUndoButton(page).click();
    await expectCanvas(page, photoPixels(PHOTO_A), 'Undo on the survivor restores its file');
    await getRedoButton(page).click();
    await expectCanvas(page, a, 'Redo on the survivor restores its edit');

    await addSecondPhoto(page, pathC);

    const fileC = photoPixels(PHOTO_C);
    await expectCanvas(page, fileC, 'C opens with exactly the pixels of its file');
    expect(difference(fileC, b)).not.toBe('identical');
    await expectHistoryEnds(page, false, false);
    await expectAvailable(page, LEDGER_BUDGET_BYTES - 2 * RASTER_BYTES, 'C is charged once');
    expect(difference(await exportPng(page, testInfo, 'third'), fileC)).toBe('identical');
    await showPhoto(page, 0, a, 'A is unchanged by C');
    await showPhoto(page, 1, fileC, 'C is unchanged by A');
  });
});

/** e2e/fixtures/README.md records the source and the CC0 licence of this photograph. */
const PHOTOGRAPH = {
  file: 'fixtures/landscape-photo.jpg',
  sha256: 'b22b6cdeb8425f0c2f2f19b54e521361638c6a0093c9ee7948f3cc165cae7ca4',
};
const CROP = 480;

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const rgbaOf = (encoded: Buffer) => sharp(encoded).ensureAlpha().raw().toBuffer();

/** The live canvas as RGBA bytes. It crosses the protocol as one PNG string, not as a million numbers. */
async function canvasRgba(page: Page): Promise<Buffer> {
  const url = await getWorkspaceCanvas(page).evaluate((element) =>
    (element as HTMLCanvasElement).toDataURL('image/png')
  );
  return rgbaOf(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
}

/** Saves the live photo and answers the downloaded RGBA bytes. */
async function downloadRgba(page: Page, testInfo: TestInfo, name: string): Promise<Buffer> {
  await openSaveDialog(page);
  await fillSaveDialog(page, name, PNG_EXPORT.label);
  const download = await submitSaveDialogForDownload(page, PNG_EXPORT);
  const savedPath = testInfo.outputPath(`${name}.png`);
  await download.saveAs(savedPath);
  const bytes = await readFile(savedPath);
  expect(bytes.subarray(0, 8).toString('hex'), 'the PNG signature').toBe('89504e470d0a1a0a');
  expect(await sharp(bytes).metadata()).toMatchObject({ width: CROP, height: CROP });
  return rgbaOf(bytes);
}

/** Draws on the live photo and waits until its own tile has been redrawn. */
async function strokeAndAwaitTile(page: Page, tile: number | null, stroke: Stroke): Promise<void> {
  const thumb = tile === null ? null : tabs(page).nth(tile).getByTestId('photo-carousel-thumb');
  const before = await thumb?.getAttribute('src');
  await drawStroke(page, stroke, { width: CROP, height: CROP });
  if (thumb) await expect(thumb).not.toHaveAttribute('src', before!);
}

test.describe('two photographs opened through the test-only second-photo profile', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });
  test.use({ viewport: { width: 1440, height: 900 } });

  test('each is shown with its own picture and title, and saves its own bytes', async ({ page }, testInfo) => {
    const source = await readFile(path.join(testInfo.config.rootDir, PHOTOGRAPH.file));
    expect(sha256(source), 'the recorded photograph').toBe(PHOTOGRAPH.sha256);
    // Two regions of the photograph that do not overlap, as static sRGB PNGs with the same file name.
    const crops = [0, CROP].map((left, index) => ({ left, path: testInfo.outputPath(`crop-${index}`, 'photo.png') }));
    for (const crop of crops) {
      await mkdir(path.dirname(crop.path), { recursive: true });
      await sharp(source)
        .extract({ left: crop.left, top: 80, width: CROP, height: CROP })
        .toColourspace('srgb')
        .png()
        .toFile(crop.path);
    }
    const fileRgba = await Promise.all(crops.map(async (crop) => rgbaOf(await readFile(crop.path))));
    expect(fileRgba[0]!.equals(fileRgba[1]!), 'the two photos differ').toBe(false);

    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await installWorkspaceLedger(page, 64 * 1024 * 1024);
    await installTestOnlyProfile(page, CROP);
    await openFile(page, crops[0]!.path);
    await expect.poll(() => canvasSize(page)).toEqual({ width: CROP, height: CROP });
    await expect.poll(async () => (await canvasRgba(page)).equals(fileRgba[0]!)).toBe(true);
    await holdLedgerBytes(page, CROP * CROP * 4);
    await strokeAndAwaitTile(page, null, { ...STROKE_A, fromX: 60, toX: 420, y: 120 });
    const editedA = await canvasRgba(page);
    expect(editedA.equals(fileRgba[0]!), 'the stroke changed A').toBe(false);

    await addSecondPhoto(page, crops[1]!.path);
    await expect.poll(async () => (await canvasRgba(page)).equals(fileRgba[1]!)).toBe(true);
    await strokeAndAwaitTile(page, 1, { ...STROKE_B, fromX: 60, toX: 420, y: 360 });
    const editedB = await canvasRgba(page);
    expect(editedB.equals(fileRgba[1]!), 'the stroke changed B').toBe(false);

    const shots: Record<string, string> = {};
    for (const [index, name, edited] of [
      [0, 'a-active', editedA],
      [1, 'b-active', editedB],
    ] as const) {
      await tabs(page).nth(index).click();
      await expect(tabs(page).nth(index)).toHaveAttribute('aria-selected', 'true');
      await expect.poll(async () => (await canvasRgba(page)).equals(edited)).toBe(true);
      await expect(tabs(page).nth(0)).toHaveAccessibleName('photo.png (1) unsaved changes');
      await expect(tabs(page).nth(1)).toHaveAccessibleName('photo.png (2) unsaved changes');
      // Off the carousel, so that no tile is magnified in the picture.
      await page.mouse.move(0, 0);
      await expect(page.getByTestId('photo-carousel-lens-item').nth(index)).toBeHidden();
      const shot = testInfo.outputPath(`${name}.png`);
      await testInfo.attach(name, { body: await page.screenshot({ path: shot }), contentType: 'image/png' });
      shots[name] = sha256(await readFile(shot));
    }

    await tabs(page).nth(0).click();
    await expect.poll(async () => (await canvasRgba(page)).equals(editedA)).toBe(true);
    expect((await downloadRgba(page, testInfo, 'photograph-a')).equals(editedA), 'the download of A is A').toBe(true);
    await tabs(page).nth(1).click();
    await expect.poll(async () => (await canvasRgba(page)).equals(editedB)).toBe(true);
    expect((await downloadRgba(page, testInfo, 'photograph-b')).equals(editedB), 'the download of B is B').toBe(true);

    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: testInfo.config.rootDir, encoding: 'utf8' }).trim();
    await testInfo.attach('receipt', {
      contentType: 'application/json',
      body: JSON.stringify(
        {
          photograph: PHOTOGRAPH,
          files: await Promise.all(
            crops.map(async (crop) => ({
              title: 'photo.png',
              left: crop.left,
              width: CROP,
              height: CROP,
              sha256: sha256(await readFile(crop.path)),
            }))
          ),
          screenshots: shots,
          revision: git('rev-parse', 'HEAD'),
          uncommitted: git('status', '--porcelain') !== '',
          browser: page.context().browser()!.version(),
          devicePixelRatio: await page.evaluate(() => window.devicePixelRatio),
          backend: 'canvas 2D, headless',
          admission: 'test-only profile (PEWORK-1432); not a decoder qualification',
        },
        null,
        2
      ),
    });
  });
});
