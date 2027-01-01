import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32 } from 'node:zlib';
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
import { discardPrompt, expectNoDiscardPrompt } from './helpers/discard-prompt';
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
 *
 * Aggregate refusal equality and growth are general counter checks only; they cannot assign a charge to one photo,
 * prove retirement, or prove workspace teardown. Those assertions await the immutable owner receipt in PEMSG-10526.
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
/** B's second stroke, so that B's History is longer than A's. */
const STROKE_B_SECOND: Stroke = { hex: '#ffffff', rgba: [255, 255, 255, 255], fromX: 38, toX: 56, y: 14 };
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

/** Rows and columns within this of a stroke may differ from what was under it; the brush and its soft edge stay inside. */
const STROKE_REACH = 10;

/** A raster with one more stroke: the core is painted, and every pixel away from the stroke is the base's own. */
function expectStroked(pixels: readonly number[], base: readonly number[], stroke: Stroke): void {
  expect(strokeCoreDistance(pixels, stroke), 'the core of the stroke').toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
  const awayFromStroke = pixels.map((value, index) => {
    const x = Math.floor(index / 4) % SIZE;
    const y = Math.floor(index / 4 / SIZE);
    const near =
      x >= stroke.fromX - STROKE_REACH && x <= stroke.toX + STROKE_REACH && Math.abs(y - stroke.y) <= STROKE_REACH;
    return near ? base[index] : value;
  });
  expect(difference(awayFromStroke, base), 'every pixel away from the stroke').toBe('identical');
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
  expectStroked(edited, photoPixels(photo), stroke);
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

/** Aggregate observations are regression checks only; PEMSG-10526 records the outstanding exact owner receipt. */
type LedgerSnapshot = Readonly<{
  liveBytes: number;
  unmaterializedBytes: number;
  liveAllocations: number;
  openReservations: number;
  headroomBytes: number;
  cancelledBytes: number;
  availableBytes: number;
}>;

const ledgerSnapshot = (page: Page) =>
  page.evaluate(async (): Promise<LedgerSnapshot> => {
    const { getWorkspaceLedger } = await import(
      new URL('/src/contexts/open-admission-gate.ts', window.location.origin).href
    );
    const state = getWorkspaceLedger().snapshot();
    return {
      liveBytes: state.liveBytes,
      unmaterializedBytes: state.unmaterializedBytes,
      liveAllocations: state.liveAllocations,
      openReservations: state.openReservations,
      headroomBytes: state.headroomBytes,
      cancelledBytes: state.cancelledBytes,
      availableBytes: state.availableBytes,
    };
  });

async function expectLedgerSnapshot(page: Page, expected: LedgerSnapshot, message: string): Promise<void> {
  await expect.poll(() => ledgerSnapshot(page), { message }).toEqual(expected);
}

async function expectLedgerGrowth(page: Page, baseline: LedgerSnapshot, message: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const current = await ledgerSnapshot(page);
        return current.liveBytes > baseline.liveBytes && current.liveAllocations > baseline.liveAllocations;
      },
      { message }
    )
    .toBe(true);
}

/**
 * Counts, from now on, the two steps of decoding a file: an object URL for a `File` and a bitmap from an `<img>`. The
 * carousel's thumbnails also make object URLs and bitmaps, from a `Blob` and from canvases, and are not counted.
 */
async function countDecodes(page: Page): Promise<() => Promise<{ files: number; images: number }>> {
  const counter = await page.evaluateHandle(() => {
    const calls = { files: 0, images: 0 };
    const createUrl = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (source) => {
      if (source instanceof File) calls.files += 1;
      return createUrl(source);
    };
    const createBitmap = globalThis.createImageBitmap;
    globalThis.createImageBitmap = new Proxy(createBitmap, {
      apply(target, thisArg, args) {
        if (args[0] instanceof HTMLImageElement) calls.images += 1;
        return Reflect.apply(target, thisArg, args);
      },
    });
    return calls;
  });
  return () => counter.evaluate((calls) => ({ ...calls }));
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

/** The History panel's entries as it lists them, oldest first; the current one carries its marker. */
const historyEntries = (page: Page) => page.getByTitle('Click to go back to this state');

/** History text and cursor identity, so switching or closing a parked photo cannot silently move A's cursor. */
const historySnapshot = (page: Page) =>
  historyEntries(page).evaluateAll((rows) =>
    rows.map((row) => ({
      id: row.getAttribute('data-history-id'),
      text: row.textContent?.trim() ?? '',
      current: row.getAttribute('aria-current') === 'step',
    }))
  );

/** A and B with the same file name from different folders, each opened and stroked; B is left live. */
async function openTwoStrokedPhotos(
  page: Page,
  testInfo: TestInfo
): Promise<{
  a: number[];
  b: number[];
  releaseA: () => Promise<void>;
  ledgerAtA: LedgerSnapshot;
}> {
  const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
  const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
  await openPhotoA(page, pathA);
  const releaseA = await holdLedgerBytes(page, RASTER_BYTES);
  const a = await strokePhoto(page, PHOTO_A, STROKE_A);
  const ledgerAtA = await ledgerSnapshot(page);
  await addSecondPhoto(page, pathB);
  await expectCanvas(page, photoPixels(PHOTO_B), 'B opens with exactly the pixels of its file');
  await expectHistoryEnds(page, false, false);
  await expectLedgerGrowth(page, ledgerAtA, 'a successfully adopted photo increases aggregate ledger use');
  const b = await strokePhoto(page, PHOTO_B, STROKE_B);
  return { a, b, releaseA, ledgerAtA };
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
    expectStroked(exportedEdit, photoPixels(PHOTO_A), STROKE_A);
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
    const ledgerAtA = await ledgerSnapshot(page);
    const historyOfA = await historyEntries(page).allInnerTexts();
    expect(historyOfA, 'the opened photo and its stroke').toHaveLength(2);

    // One byte short of B's raster and staged canvases: refused before any decode, and A is as it was.
    const need = RASTER_BYTES + STAGED_BYTES;
    const release = await holdLedgerBytes(page, -(need - 1));
    const ledgerBeforeRefusal = await ledgerSnapshot(page);
    const decodes = await countDecodes(page);
    await chooseAddPhoto(page, pathB);
    await expect(page.getByRole('status')).toContainText('not enough memory');
    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expectCanvas(page, a, 'the refused photo leaves A as edited');
    await expectHistoryEnds(page, true, false);
    expect(await decodes(), 'nothing was decoded for the refused photo').toEqual({ files: 0, images: 0 });
    await expectLedgerSnapshot(page, ledgerBeforeRefusal, 'refusing the photo leaves the aggregate ledger unchanged');
    await release();
    await expectLedgerSnapshot(page, ledgerAtA, 'releasing the harness limit restores the pre-refusal snapshot');

    await addSecondPhoto(page, pathB);
    const decoded = await decodes();
    expect(decoded.files, 'the admitted file is handed to the browser decoder').toBeGreaterThan(0);
    expect(decoded.images, 'and its picture becomes the document bitmap').toBeGreaterThan(0);
    await expectCanvas(page, photoPixels(PHOTO_B), 'B opens with exactly the pixels of its file');
    await expectHistoryEnds(page, false, false);
    await expectLedgerGrowth(page, ledgerAtA, 'a successfully adopted photo increases aggregate ledger use');
    await expect(tabs(page).nth(0)).toHaveAccessibleName('photo.png (1) unsaved changes');
    await expect(tabs(page).nth(1)).toHaveAccessibleName('photo.png (2)');
    const bFirst = await strokePhoto(page, PHOTO_B, STROKE_B);
    await drawStroke(page, STROKE_B_SECOND, { width: SIZE, height: SIZE });
    await getUndoButton(page).click();
    await expectCanvas(page, bFirst, 'Undo takes back only the second stroke of B');
    await getRedoButton(page).click();
    await expect
      .poll(async () => strokeCoreDistance(await canvasPixels(page), STROKE_B_SECOND))
      .toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
    const b = await canvasPixels(page);
    expectStroked(b, bFirst, STROKE_B_SECOND);
    const historyOfB = await historyEntries(page).allInnerTexts();
    expect(historyOfB, 'the added photo and its two strokes').toHaveLength(3);

    await showPhoto(page, 0, a, 'A comes back with its own stroke');
    await expect(historyEntries(page), 'A lists its own History').toHaveText(historyOfA, { useInnerText: true });
    await expectHistoryEnds(page, true, false);
    await getUndoButton(page).click();
    await expectCanvas(page, photoPixels(PHOTO_A), 'Undo on A restores the file of A');
    await expectHistoryEnds(page, false, true);

    await showPhoto(page, 1, b, 'B keeps its strokes while A is undone');
    await expect(historyEntries(page), 'B lists its own History').toHaveText(historyOfB, { useInnerText: true });
    await expectHistoryEnds(page, true, false);
    await getUndoButton(page).click();
    await expectCanvas(page, bFirst, 'Undo on B takes back its second stroke');
    await getUndoButton(page).click();
    await expectCanvas(page, photoPixels(PHOTO_B), 'a second Undo on B restores the file of B');
    await expectHistoryEnds(page, false, true);

    await showPhoto(page, 0, photoPixels(PHOTO_A), 'A is still undone');
    await expectHistoryEnds(page, false, true);
    await getRedoButton(page).click();
    await expectCanvas(page, a, 'Redo on A restores the stroke of A');

    await showPhoto(page, 1, photoPixels(PHOTO_B), 'B is still undone');
    await expectHistoryEnds(page, false, true);
    await getRedoButton(page).click();
    await expectCanvas(page, bFirst, 'Redo on B restores its first stroke');
    await getRedoButton(page).click();
    await expectCanvas(page, b, 'a second Redo on B restores both strokes');
  });

  test('Save writes the live photo its own pixels and leaves the other one unsaved and untouched', async ({
    page,
  }, testInfo) => {
    const { a, b } = await openTwoStrokedPhotos(page, testInfo);
    const fileA = photoPixels(PHOTO_A);
    const fileB = photoPixels(PHOTO_B);

    const savedB = await exportPng(page, testInfo, 'saved-b');
    expect(difference(savedB, b), 'the download of B is B').toBe('identical');
    expectStroked(savedB, fileB, STROKE_B);
    await expect(tabs(page).nth(1)).toHaveAccessibleName('saved-b');
    await expect(tabs(page).nth(0)).toHaveAccessibleName('photo.png unsaved changes');

    await showPhoto(page, 0, a, 'saving B leaves A as edited');
    await expectHistoryEnds(page, true, false);
    const savedA = await exportPng(page, testInfo, 'saved-a');
    expect(difference(savedA, a), 'the download of A is A').toBe('identical');
    expectStroked(savedA, fileA, STROKE_A);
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
    expect(difference(await exportPng(page, testInfo, 'a-redone'), a)).toBe('identical');
  });

  test('a dirty B and a parked dirty third photo close without changing A', async ({ page }, testInfo) => {
    const { a, b, releaseA, ledgerAtA } = await openTwoStrokedPhotos(page, testInfo);
    const pathC = await writePhoto(testInfo, 'c', PHOTO_C);

    await expectCanvas(page, b, 'B is edited before it is parked');
    const bHistory = await historySnapshot(page);
    expect(bHistory, 'B has its own file and stroke History').toHaveLength(2);
    expect(
      bHistory.filter((entry) => entry.current),
      'B has one current History cursor'
    ).toHaveLength(1);
    await expect(tabs(page).nth(1)).toHaveAccessibleName('photo.png (2) unsaved changes');

    await showPhoto(page, 0, a, 'A is active while B stays parked');
    const aHistory = await historySnapshot(page);
    expect(aHistory, 'A has its own file and stroke History').toHaveLength(2);
    expect(
      aHistory.filter((entry) => entry.current),
      'A has one current History cursor'
    ).toHaveLength(1);
    await showPhoto(page, 1, b, 'B is selected for its dirty close');
    await expect(tabs(page).nth(0)).toHaveAccessibleName('photo.png (1) unsaved changes');
    await expect(tabs(page).nth(1)).toHaveAccessibleName('photo.png (2) unsaved changes');
    await expectHistoryEnds(page, true, false);

    await tabs(page).nth(1).hover(); // The close button takes the pointer only while its photo is hovered.
    await page.getByRole('button', { name: 'Close photo.png (2) and discard unsaved changes' }).click();

    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expectCanvas(page, a, 'closing selected B leaves A active with its exact pixels');
    expect(await historySnapshot(page), 'closing B leaves A History and cursor unchanged').toEqual(aHistory);
    await expectHistoryEnds(page, true, false);
    expect(difference(await exportPng(page, testInfo, 'survivor'), a)).toBe('identical');
    await getUndoButton(page).click();
    await expectCanvas(page, photoPixels(PHOTO_A), 'Undo on the survivor restores its file');
    await getRedoButton(page).click();
    await expectCanvas(page, a, 'Redo on the survivor restores its edit');

    await addSecondPhoto(page, pathC);

    const fileC = photoPixels(PHOTO_C);
    await expectCanvas(page, fileC, 'C opens with exactly the pixels of its file');
    await expectHistoryEnds(page, false, false);
    await expectLedgerGrowth(page, ledgerAtA, 'a successfully adopted third photo increases aggregate ledger use');
    expect(difference(await exportPng(page, testInfo, 'third'), fileC)).toBe('identical');
    const c = await strokePhoto(page, PHOTO_C, STROKE_A);
    await expect(tabs(page).nth(1)).toHaveAccessibleName('third unsaved changes');
    await showPhoto(page, 0, a, 'A remains active while C stays parked');
    expect(await historySnapshot(page), 'A History and cursor survive B retirement and C adoption').toEqual(aHistory);
    await showPhoto(page, 1, c, 'C remains distinct from A when revisited');
    await expectHistoryEnds(page, true, false);
    await expect(tabs(page).nth(1)).toHaveAccessibleName('third unsaved changes');
    await showPhoto(page, 0, a, 'A remains active while C is parked for close');
    expect(await historySnapshot(page), 'A History and cursor stay unchanged after revisiting C').toEqual(aHistory);

    await tabs(page).nth(1).hover();
    await page.getByRole('button', { name: 'Close third and discard unsaved changes', exact: true }).click();
    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expectCanvas(page, a, 'A is shown after C is closed');
    expect(await historySnapshot(page), 'closing C leaves A History and cursor unchanged').toEqual(aHistory);
    await expectHistoryEnds(page, true, false);
    await releaseA();
  });
});

test.describe('File commands preserve the existing dirty photo in the two-photo profile', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await installWorkspaceLedger(page);
    await installTestOnlyProfile(page);
  });

  async function prepareDirtyPhoto(page: Page, testInfo: TestInfo) {
    await openPhotoA(page, await writePhoto(testInfo, 'a', PHOTO_A));
    const release = await holdLedgerBytes(page, RASTER_BYTES);
    const edited = await strokePhoto(page, PHOTO_A, STROKE_A);
    await drawStroke(page, STROKE_B_SECOND, { width: SIZE, height: SIZE });
    await expect(getRedoButton(page)).toBeDisabled();
    await expect.poll(() => historyEntries(page).count(), { message: 'A has both committed strokes' }).toBe(3);
    await expect
      .poll(() => canvasPixels(page).then((pixels) => strokeCoreDistance(pixels, STROKE_B_SECOND)))
      .toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
    const future = await canvasPixels(page);
    await getUndoButton(page).click();
    await expectCanvas(page, edited, 'A is dirty with its second stroke available to redo');
    await expectHistoryEnds(page, true, true);
    return { edited, future, history: await historyEntries(page).allInnerTexts(), release };
  }

  async function expectDirtyPhotoUnchanged(
    page: Page,
    photo: Awaited<ReturnType<typeof prepareDirtyPhoto>>
  ): Promise<void> {
    await expectCanvas(page, photo.edited, 'A keeps its accepted raster');
    await expect(historyEntries(page)).toHaveText(photo.history, { useInnerText: true });
    await expectHistoryEnds(page, true, true);
  }

  async function enterNew(page: Page): Promise<void> {
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-new-button').click();
    await expect(
      page.getByTestId('new-image-dialog').or(discardPrompt(page)).first(),
      'File New must show its size dialog or the unexpected discard prompt'
    ).toBeVisible();
    await expectNoDiscardPrompt(page);
    await expect(page.getByTestId('new-image-dialog')).toBeVisible();
  }

  async function openChooserWithoutDiscard(page: Page) {
    await page.getByTestId('header-file-menu-button').click();
    const outcome = Promise.race([
      page.waitForEvent('filechooser').then((chooser) => ({ kind: 'chooser' as const, chooser })),
      discardPrompt(page)
        .waitFor({ state: 'visible' })
        .then(() => ({ kind: 'discard' as const })),
    ]);
    // Start the chooser listener before the menu click, and surface a discard prompt before it can stall the test.
    const [opened] = await Promise.all([outcome, page.getByTestId('header-file-open-button').click()]);
    if (opened.kind === 'discard') throw new Error('Additive File Open requested discard of the dirty photo');
    await expectNoDiscardPrompt(page);
    return opened.chooser;
  }

  test('cancelled New keeps A, then successful New opens a separate blank tab', async ({ page }, testInfo) => {
    const photo = await prepareDirtyPhoto(page, testInfo);
    try {
      await enterNew(page);
      await page.getByTestId('new-image-dialog-cancel-button').click();
      await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
      await expect(tabs(page)).toHaveCount(0);
      await expectDirtyPhotoUnchanged(page, photo);

      await enterNew(page);
      await page.getByTestId('new-image-width-input').fill('48');
      await page.getByTestId('new-image-height-input').fill('40');
      await page.getByTestId('new-image-dialog-submit-button').click();
      await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
      await expectNoDiscardPrompt(page);
      await expect(tabs(page)).toHaveCount(2);
      await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
      await expect.poll(() => canvasSize(page)).toEqual({ width: 48, height: 40 });
      const blank = new Array<number>(48 * 40 * 4).fill(255);
      await expectCanvas(page, blank, 'the new image is the white 48 by 40 that was asked for');
      await expect(tabs(page).nth(1)).toHaveAccessibleName('Untitled unsaved changes');
      await expectHistoryEnds(page, false, false);

      await showPhoto(page, 0, photo.edited, 'A remains available after New');
      await expect(tabs(page).nth(0)).toHaveAccessibleName('photo.png unsaved changes');
      await expectDirtyPhotoUnchanged(page, photo);
      await getRedoButton(page).click();
      await expectCanvas(page, photo.future, 'Redo brings back exactly the stroke that was undone');
      await showPhoto(page, 1, blank, 'the new image is as it was made');
    } finally {
      await photo.release();
    }
  });

  test('File Open cancels cleanly, refuses under pressure, then adds a same-name photo', async ({ page }, testInfo) => {
    const photo = await prepareDirtyPhoto(page, testInfo);
    try {
      const fileB = await writePhoto(testInfo, 'b', PHOTO_B);
      const cancelled = await openChooserWithoutDiscard(page);
      await cancelled.element().dispatchEvent('cancel');
      await expect(tabs(page)).toHaveCount(0);
      await expectDirtyPhotoUnchanged(page, photo);

      const releasePressure = await holdLedgerBytes(page, -1);
      const decodes = await countDecodes(page);
      try {
        await (await openChooserWithoutDiscard(page)).setFiles(fileB);
        await expect(page.getByRole('status')).toContainText(/memory/i);
        await expectNoDiscardPrompt(page);
        await expect(tabs(page)).toHaveCount(0);
        await expectDirtyPhotoUnchanged(page, photo);
        expect(await decodes()).toEqual({ files: 0, images: 0 });
      } finally {
        await releasePressure();
      }

      await (await openChooserWithoutDiscard(page)).setFiles(fileB);
      await expect(tabs(page)).toHaveCount(2);
      await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
      await expectCanvas(page, photoPixels(PHOTO_B), 'B is the actual same-name PNG from a different folder');
      await expectHistoryEnds(page, false, false);
      expect(await decodes(), 'B is decoded once').toEqual({ files: 1, images: 1 });

      await showPhoto(page, 0, photo.edited, 'A remains available after File Open');
      await expect(tabs(page).nth(0)).toHaveAccessibleName('photo.png (1) unsaved changes');
      await expect(tabs(page).nth(1)).toHaveAccessibleName('photo.png (2)');
      await expectDirtyPhotoUnchanged(page, photo);
      await getRedoButton(page).click();
      await expectCanvas(page, photo.future, 'Redo brings back exactly the stroke that was undone');
      await expectHistoryEnds(page, true, false);
    } finally {
      await photo.release();
    }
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

/**
 * A photograph with its stroke: the core is painted at three places along it, and every byte away from the stroke is
 * the file's own.
 */
function expectPhotographStroked(raster: Buffer, file: Buffer, stroke: Stroke): void {
  for (const x of [stroke.fromX + 20, (stroke.fromX + stroke.toX) / 2, stroke.toX - 20]) {
    const at = (stroke.y * CROP + x) * 4;
    const far = Math.max(...stroke.rgba.map((value, channel) => Math.abs(raster[at + channel]! - value)));
    expect(far, `the core of the stroke at (${x}, ${stroke.y})`).toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
  }
  const awayFromStroke = Buffer.from(raster);
  for (let y = stroke.y - STROKE_REACH; y <= stroke.y + STROKE_REACH; y += 1) {
    const from = (y * CROP + stroke.fromX - STROKE_REACH) * 4;
    const to = (y * CROP + stroke.toX + STROKE_REACH + 1) * 4;
    file.copy(awayFromStroke, from, from, to);
  }
  expect(awayFromStroke.equals(file), 'every byte away from the stroke').toBe(true);
}

/** Draws on the live photo, checks exact Undo and Redo, and returns its raster as History repaints it. */
async function strokePhotograph(page: Page, stroke: Stroke, file: Buffer): Promise<Buffer> {
  await drawStroke(page, stroke, { width: CROP, height: CROP });
  await getUndoButton(page).click();
  await expect
    .poll(async () => (await canvasRgba(page)).equals(file), { message: 'Undo restores the file' })
    .toBe(true);
  await expect(getUndoButton(page), 'the stroke is the one History entry').toBeDisabled();
  await getRedoButton(page).click();
  await expect.poll(async () => (await canvasRgba(page)).equals(file), { message: 'Redo paints' }).toBe(false);
  await expect(getRedoButton(page)).toBeDisabled();
  const edited = await canvasRgba(page);
  expectPhotographStroked(edited, file, stroke);
  // A second round: the stroke History repaints is the same to the byte every time.
  await getUndoButton(page).click();
  await expect.poll(async () => (await canvasRgba(page)).equals(file), { message: 'Undo again' }).toBe(true);
  await getRedoButton(page).click();
  await expect.poll(async () => (await canvasRgba(page)).equals(edited), { message: 'Redo is exact' }).toBe(true);
  return edited;
}

type Tile = { width: number; height: number; data: number[] };

/** The picture a photo's tile is showing. */
const tileOf = (page: Page, index: number): Promise<Tile> =>
  tabs(page)
    .nth(index)
    .getByTestId('photo-carousel-thumb')
    .evaluate(async (element) => {
      const image = element as HTMLImageElement;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const { width, height } = canvas;
      return { width, height, data: Array.from(context.getImageData(0, 0, width, height).data) };
    });

/** The mean difference per colour channel between a tile and a full-size raster scaled to the tile's size. */
async function tileDistance(tile: Tile, raster: Buffer): Promise<number> {
  const scaled = await sharp(raster, { raw: { width: CROP, height: CROP, channels: 4 } })
    .resize(tile.width, tile.height)
    .raw()
    .toBuffer();
  let total = 0;
  for (let index = 0; index < scaled.length; index += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      total += Math.abs(tile.data[index + channel]! - scaled[index + channel]!);
    }
  }
  return total / ((scaled.length / 4) * 3);
}

/** How strongly one channel exceeds another in the tile's middle column around a document row. */
function strokeStrength(tile: Tile, documentY: number, high: number, low: number): number {
  const row = Math.round((documentY / CROP) * tile.height);
  const column = Math.floor(tile.width / 2);
  return Math.max(
    ...[-2, -1, 0, 1, 2].map((offset) => {
      const index = ((row + offset) * tile.width + column) * 4;
      return tile.data[index + high]! - tile.data[index + low]!;
    })
  );
}

const PHOTOGRAPH_STROKE_A: Stroke = { ...STROKE_A, fromX: 60, toX: 420, y: 120 };
const PHOTOGRAPH_STROKE_B: Stroke = { ...STROKE_B, fromX: 60, toX: 420, y: 360 };

/** Waits until each tile is nearer its own edited photo than the other's, and carries its own stroke only. */
async function expectOwnPreviews(page: Page, editedA: Buffer, editedB: Buffer): Promise<void> {
  await expect
    .poll(
      async () => {
        const [a, b] = [await tileOf(page, 0), await tileOf(page, 1)];
        return {
          aIsA: (await tileDistance(a, editedA)) < (await tileDistance(a, editedB)),
          bIsB: (await tileDistance(b, editedB)) < (await tileDistance(b, editedA)),
          aRed: strokeStrength(a, PHOTOGRAPH_STROKE_A.y, 0, 1) > 50,
          aGreen: strokeStrength(a, PHOTOGRAPH_STROKE_B.y, 1, 0) > 50,
          bRed: strokeStrength(b, PHOTOGRAPH_STROKE_A.y, 0, 1) > 50,
          bGreen: strokeStrength(b, PHOTOGRAPH_STROKE_B.y, 1, 0) > 50,
        };
      },
      { message: 'each tile shows its own photo and edit' }
    )
    .toEqual({ aIsA: true, bIsB: true, aRed: true, aGreen: false, bRed: false, bGreen: true });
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
    const editedA = await strokePhotograph(page, PHOTOGRAPH_STROKE_A, fileRgba[0]!);

    await addSecondPhoto(page, crops[1]!.path);
    await expect.poll(async () => (await canvasRgba(page)).equals(fileRgba[1]!)).toBe(true);
    const editedB = await strokePhotograph(page, PHOTOGRAPH_STROKE_B, fileRgba[1]!);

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
      await expectOwnPreviews(page, editedA, editedB);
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
    const receiptPath = testInfo.outputPath('receipt.json');
    await writeFile(
      receiptPath,
      JSON.stringify(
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
      )
    );
    await testInfo.attach('receipt', { path: receiptPath, contentType: 'application/json' });
  });
});

/**
 * Header axes against decoded axes, on the browser's own PNG decoder (PEWORK-1838). Both admitted paths take a 7x5
 * header: File > Open shows the importer's `<img>`, and Add Photo makes a bitmap from it. The raster is two red columns
 * on blue with one green pixel top right, so a quarter turn clockwise is told apart from the other ways to reach 5x7.
 */
const HEADER = { width: 7, height: 5 } as const;
const TURNED = { width: 5, height: 7 } as const;
const stored = (x: number, y: number): Rgba =>
  x === HEADER.width - 1 && y === 0 ? [0, 255, 0, 255] : x < 2 ? [255, 0, 0, 255] : [0, 0, 255, 255];

const raster = (size: { width: number; height: number }, at: (x: number, y: number) => Rgba): number[] =>
  Array.from({ length: size.width * size.height }, (_, i) => at(i % size.width, Math.floor(i / size.width))).flat();
const AS_STORED = raster(HEADER, stored);
const QUARTER_TURNED = raster(TURNED, (x, y) => stored(y, HEADER.height - 1 - x));

/** A big-endian eXIf chunk holding the Orientation tag alone. */
function orientationChunk(orientation: number): Buffer {
  const body = Buffer.from([
    ...Buffer.from('eXIfMM'),
    ...[0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0],
  ]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(body.length - 4, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  return chunk;
}

async function writeOrientedPhoto(testInfo: TestInfo, orientation: number | null): Promise<string> {
  const plain = await sharp(Buffer.from(AS_STORED), { raw: { ...HEADER, channels: 4 } })
    .png()
    .toBuffer();
  // The signature and IHDR are the first 33 bytes; eXIf goes right after them, ahead of the image data.
  const bytes =
    orientation === null
      ? plain
      : Buffer.concat([plain.subarray(0, 33), orientationChunk(orientation), plain.subarray(33)]);
  const filePath = testInfo.outputPath('oriented.png');
  await writeFile(filePath, bytes);
  return filePath;
}

test.describe('a PNG with a non-square header through both admitted paths', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await installWorkspaceLedger(page);
    await installTestOnlyProfile(page);
  });

  for (const { orientation, name, size, pixels } of [
    { orientation: null, name: 'no orientation', size: HEADER, pixels: AS_STORED },
    { orientation: 1, name: 'eXIf orientation 1', size: HEADER, pixels: AS_STORED },
    { orientation: 6, name: 'eXIf orientation 6', size: TURNED, pixels: QUARTER_TURNED },
  ]) {
    test(`with ${name}, File > Open and Add Photo both show ${size.width}x${size.height}`, async ({
      page,
    }, testInfo) => {
      const filePath = await writeOrientedPhoto(testInfo, orientation);

      // Not the default Brush: its options preview cannot size a surface for a document this small and throws.
      await clickToolButton(page, 'reposition');
      await openFile(page, filePath);
      await expect.poll(() => canvasSize(page), { message: 'the size of the opened photo' }).toEqual(size);
      await expectCanvas(page, pixels, 'the opened photo');

      // Harness's stand-in for A's charge, which the product does not make.
      await holdLedgerBytes(page, pixels.length);
      await addSecondPhoto(page, filePath);
      await expect.poll(() => canvasSize(page), { message: 'the size of the added photo' }).toEqual(size);
      await expectCanvas(page, pixels, 'the added photo');
      await showPhoto(page, 0, pixels, 'A after Add Photo');
    });
  }
});
