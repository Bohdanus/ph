import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writePsdBuffer } from 'ag-psd';
import { canvasRedrawClip, waitForCanvasPixels } from './helpers/canvas-redraw';
import { documentClipInBox } from './helpers/document-sampling';
import {
  dominantRed,
  drawLineFromDocument,
  getColorAtPoint,
  getWorkspaceCanvas,
  hasRedPixels,
  loadImageData,
  viewportClip,
  type ViewportClip,
  type ImageDataResult,
  type BoundingBox,
  type CanvasPixelPredicate,
} from './helpers/canvas-helpers';
import { captureCanvasScreenshot } from './helpers/cdp-helpers';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import {
  acceptDiscardPrompt,
  acceptDiscardPromptIfPresent,
  declineDiscardPrompt,
  discardPromptMessage,
  expectNoDiscardPrompt,
} from './helpers/discard-prompt';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { decodeWorkspaceRaster, readReplacementWorkspaceRaster } from './helpers/workspace-raster-read';
import {
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
  type ExportFormat,
} from './export/helpers';

/**
 * The committed fixture, relative to `testInfo.config.rootDir` (Playwright's
 * `testDir`, this repository's `e2e/`). `e2e/fixtures/README.md` records how the
 * pixels below are produced and how to re-derive them.
 */
const FIXTURE_PATH_FROM_ROOT = 'fixtures/split-half-red-blue.png';
/** 64x64: the image's pixel size becomes the opened document's size (src/hooks/useApp.ts:143-147). */
const FIXTURE_DOCUMENT_SIZE = 64;
/** Columns [0, 31] of the fixture: rgb(255, 0, 0), alpha 255. */
const FIXTURE_LEFT_RGB = { red: 255, green: 0, blue: 0 };
/** Columns [32, 63] of the fixture: rgb(0, 0, 255), alpha 255. */
const FIXTURE_RIGHT_RGB = { red: 0, green: 0, blue: 255 };
const IMPORT_PSD_LEFT_RGB = { red: 23, green: 167, blue: 71 };
const IMPORT_PSD_RIGHT_RGB = { red: 179, green: 61, blue: 137 };

/**
 * Sampling radius, in image pixels, for the fixture's exact-colour reads. The
 * halves meet at the document's horizontal midpoint; every point asserted here is
 * at least a tenth of the document width away from it, and the measured captures
 * return the same values at radius 1 and radius 3, so the exact-value assertion is
 * not resting on a single pixel.
 */
const FIXTURE_SAMPLE_RADIUS = 2;

/** Relative positions inside the opened document, as fractions of its own width. */
const FIXTURE_LEFT_SAMPLE_X = 0.25;
const FIXTURE_LEFT_NEAR_SPLIT_X = 0.4;
const FIXTURE_RIGHT_NEAR_SPLIT_X = 0.6;
const FIXTURE_RIGHT_SAMPLE_X = 0.75;
/** Vertical centre, where the fixture is solid across the whole row. */
const FIXTURE_SAMPLE_Y = 0.5;

/**
 * Where the fixture's two halves meet, as a fraction of the document's width. The
 * fixture is a 64px image split at column 32, so the true value is exactly 0.5. The
 * band is a rasterisation allowance, not a tolerance on the claim: only the one or
 * two columns straddling the boundary are blended, and both edges of that boundary
 * still have to sit within 2% of the midpoint.
 */
const FIXTURE_SPLIT_BAND = { min: 0.48, max: 0.52 } as const;

/** `exportAndVerify`'s budget, reused because this spec is bound by the same encoders plus a reload. */
const ROUNDTRIP_TEST_TIMEOUT_MS = INTEGRATION_TEST_TIMEOUT_MS;

const PNG_FORMAT: ExportFormat = { label: 'PNG', extension: '.png', verification: 'browser-pixels' };
const SVG_FORMAT: ExportFormat = { label: 'SVG (flattened)', extension: '.svg', verification: 'browser-pixels' };

/** The stroke colour the round trip puts on the canvas and reads back. */
const STROKE_HEX = '#ff0000';

type FileRoundTripOpenProbe = { heldDecodeCount: number; release: () => void };
type FileRoundTripOpenWindow = Window & { __fileRoundTripOpenProbe?: FileRoundTripOpenProbe };
type FileRoundTripOpenSnapshot =
  { state: 'pending'; detail: string } | { state: 'ready'; documentId: string; dataUrl: string };

function expectedTransparentGifFirstFrame(): ImageDataResult {
  const width = 64;
  const height = 64;
  const quadrantColors = [
    [255, 0, 0],
    [0, 0, 255],
    [0, 255, 0],
    [255, 255, 0],
  ] as const;
  const transparentPixels = new Set(['5,7', '42,11', '23,51', '55,38']);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      if (transparentPixels.has(`${x},${y}`)) continue;
      const quadrant = (x < width / 2 ? 0 : 1) + (y < height / 2 ? 0 : 2);
      const [red, green, blue] = quadrantColors[quadrant]!;
      data[offset] = red;
      data[offset + 1] = green;
      data[offset + 2] = blue;
      data[offset + 3] = 255;
    }
  }
  return { width, height, data };
}

interface Rgb {
  red: number;
  green: number;
  blue: number;
}

function isExactly(actual: Rgb | null, expected: Rgb): boolean {
  return (
    actual !== null && actual.red === expected.red && actual.green === expected.green && actual.blue === expected.blue
  );
}

/**
 * Where an opened document's own pixels land inside the workspace canvas's CSS box.
 *
 * The canvas element is `h-full w-full object-contain` (src/components/Main/Main.tsx:177)
 * over a backing store resized to the document's own pixel size
 * (src/hooks/useApp.ts:62-64, reached from `setImageFromUpload`). A replaced element
 * with `object-contain` scales its content to fit and centres it, so the document is
 * scaled by `min(box.w / doc.w, box.h / doc.h)` and letterboxed on the slack axis.
 *
 * This is what makes the fixture's halves addressable at all. It is used to aim the
 * capture and the poll, not to decide what the pixels are: every read below is a
 * fraction of the captured rect, and `measureFixtureSplit` measures the colour change
 * from the pixels. So an error in this arithmetic can move where the reads are taken
 * but cannot invent a passing result - the exact values and the 0.5 split are the
 * claims, and neither is derived from this function.
 */
function documentContentRect(box: BoundingBox, documentSize: number): ViewportClip {
  const scale = Math.min(box.width / documentSize, box.height / documentSize);
  const width = documentSize * scale;
  const height = documentSize * scale;
  return viewportClip({
    x: Math.round(box.x + (box.width - width) / 2),
    y: Math.round(box.y + (box.height - height) / 2),
    width: Math.round(width),
    height: Math.round(height),
  });
}

/** Clips `rect` to whole device-independent pixels; `page.screenshot` needs integers. */
function integralClip(rect: ViewportClip): ViewportClip {
  const x = Math.max(0, Math.round(rect.x));
  const y = Math.max(0, Math.round(rect.y));
  return viewportClip({
    x,
    y,
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  });
}

/** Reads the fixture's colour at a fractional position inside a capture of its content rect. */
async function sampleFixtureColor(capture: Buffer, fractionX: number, fractionY: number): Promise<Rgb | null> {
  const image = await loadImageData(capture);
  return getColorAtPoint(
    image,
    Math.round(image.width * fractionX),
    Math.round(image.height * fractionY),
    FIXTURE_SAMPLE_RADIUS
  );
}

/**
 * True once BOTH fixture halves are on the canvas at their exact RGB values. Polled
 * by `waitForCanvasPixels` so the assertion never races the repaint.
 */
const fixtureHalvesRendered: CanvasPixelPredicate = async (capture) => {
  return (
    isExactly(await sampleFixtureColor(capture, FIXTURE_LEFT_SAMPLE_X, FIXTURE_SAMPLE_Y), FIXTURE_LEFT_RGB) &&
    isExactly(await sampleFixtureColor(capture, FIXTURE_RIGHT_SAMPLE_X, FIXTURE_SAMPLE_Y), FIXTURE_RIGHT_RGB)
  );
};

const importedPsdHalvesRendered: CanvasPixelPredicate = async (capture) => {
  return (
    isExactly(await sampleFixtureColor(capture, FIXTURE_LEFT_SAMPLE_X, FIXTURE_SAMPLE_Y), IMPORT_PSD_LEFT_RGB) &&
    isExactly(await sampleFixtureColor(capture, FIXTURE_RIGHT_SAMPLE_X, FIXTURE_SAMPLE_Y), IMPORT_PSD_RIGHT_RGB)
  );
};

function solidPsdLayer(name: string, left: number, color: { red: number; green: number; blue: number }) {
  const width = FIXTURE_DOCUMENT_SIZE / 2;
  const height = FIXTURE_DOCUMENT_SIZE;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) {
    data.set([color.red, color.green, color.blue, 255], offset);
  }
  return {
    name,
    left,
    top: 0,
    right: left + width,
    bottom: height,
    imageData: { width, height, data },
  };
}

function twoHalfRaster(
  left: { red: number; green: number; blue: number },
  right: { red: number; green: number; blue: number }
): ImageDataResult {
  const width = FIXTURE_DOCUMENT_SIZE;
  const height = FIXTURE_DOCUMENT_SIZE;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = x < width / 2 ? left : right;
      const index = (y * width + x) * 4;
      data[index] = color.red;
      data[index + 1] = color.green;
      data[index + 2] = color.blue;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

/**
 * Where the two fixture halves meet, as a fraction of the capture's width, measured
 * from the pixels rather than from `documentContentRect`.
 *
 * The fixture changes colour at column 32 of 64, so this is the strongest thing the
 * open path can be asked for: a scale, a flip or a half-and-half mistake anywhere
 * between decoding the file and compositing it moves this number. It reads the exact
 * RGB values only, so a resampling-blended boundary column is simply not a match and
 * the two exact runs it returns bracket the real transition.
 *
 * It is deliberately not a check on where the document sits inside the canvas box. That
 * is `object-contain` layout, and a fractional read is invariant to it: the same test
 * passes whether the document is letterboxed or fills the box, because a uniform scale
 * of a 50/50 split is still a 50/50 split. Asserting the letterbox here would pin CSS
 * the suite does not otherwise cover, and a margin probe was tried and removed - it
 * passed for the wrong reason as soon as the margin width was computed rather than
 * assumed.
 */
async function measureFixtureSplit(capture: Buffer): Promise<number> {
  const image = await loadImageData(capture);
  const row = Math.round(image.height * FIXTURE_SAMPLE_Y);
  let lastLeft = -1;
  let firstRight = -1;
  for (let x = 0; x < image.width; x += 1) {
    const color = await getColorAtPoint(image, x, row, 0);
    if (isExactly(color, FIXTURE_LEFT_RGB)) {
      lastLeft = x;
    } else if (isExactly(color, FIXTURE_RIGHT_RGB) && firstRight === -1) {
      firstRight = x;
    }
  }
  if (lastLeft === -1 || firstRight === -1) {
    // Both halves are already asserted exactly elsewhere; reaching here means the
    // scan's single-pixel reads disagree with the sampled ones, which is a defect in
    // the measurement rather than in the render.
    throw new Error(
      `split scan found no exact runs: lastLeft=${lastLeft}, firstRight=${firstRight} in ${image.width}x${image.height}`
    );
  }
  return (lastLeft + firstRight) / 2 / image.width;
}

/** The dominant red-dominant colour of a capture, asserted to exist before it is compared. */
async function requireDominantRed(capture: Buffer, label: string) {
  const color = await dominantRed(capture);
  expect(color, `${label}: expected a red-dominant stroke on the canvas`).not.toBeNull();
  return color!;
}

/** Captures the canvas backing pixels before CDP scales the visible CSS surface. */
async function readWorkspaceRaster(page: Page): Promise<ImageDataResult> {
  const dataUrl = await getWorkspaceCanvas(page).evaluate((canvas) =>
    (canvas as HTMLCanvasElement).toDataURL('image/png')
  );
  return decodeWorkspaceRaster(dataUrl);
}

/** Reads the document dimensions published by the active tool for the workspace canvas. */
async function readWorkspaceDocumentSize(page: Page): Promise<{ width: number; height: number }> {
  const workspace = page.getByTestId('workspace-container');
  await expect(workspace).toHaveAttribute('data-fit-document-width', /^\d+$/);
  await expect(workspace).toHaveAttribute('data-fit-document-height', /^\d+$/);
  const dimensions = await workspace.evaluate((node) => ({
    width: Number(node.getAttribute('data-fit-document-width')),
    height: Number(node.getAttribute('data-fit-document-height')),
  }));
  if (!Number.isInteger(dimensions.width) || dimensions.width <= 0) {
    throw new Error(`The app published an invalid document width: ${dimensions.width}`);
  }
  if (!Number.isInteger(dimensions.height) || dimensions.height <= 0) {
    throw new Error(`The app published an invalid document height: ${dimensions.height}`);
  }
  return dimensions;
}

/** Compares RGBA values and reports the first differing document pixel. */
function expectRasterPixelsEqual(actual: ImageDataResult, expected: ImageDataResult, label: string): void {
  expect(actual.width, `${label}: width`).toBe(expected.width);
  expect(actual.height, `${label}: height`).toBe(expected.height);
  const expectedDataLength = expected.width * expected.height * 4;
  expect(expected.data.length, `${label}: expected complete RGBA buffer length`).toBe(expectedDataLength);
  expect(actual.data.length, `${label}: actual complete RGBA buffer length`).toBe(expectedDataLength);

  const channelNames = ['red', 'green', 'blue', 'alpha'] as const;
  for (let index = 0; index < expected.data.length; index += 1) {
    if (actual.data[index] === expected.data[index]) continue;
    const pixelIndex = Math.floor(index / 4);
    const x = pixelIndex % expected.width;
    const y = Math.floor(pixelIndex / expected.width);
    const channel = channelNames[index % 4];
    expect(
      actual.data[index],
      `${label}: first mismatch at (${x}, ${y}) ${channel}; expected ${expected.data[index]}`
    ).toBe(expected.data[index]);
  }
}

/** Samples the centre of each backing-store cell to recover document-resolution RGBA pixels. */
function downsampleCanvasBacking(
  backing: ImageDataResult,
  documentWidth: number,
  documentHeight: number,
  devicePixelRatio: number
): ImageDataResult {
  if (!Number.isInteger(devicePixelRatio) || devicePixelRatio < 1) {
    throw new Error(`Expected an integer device pixel ratio, received ${devicePixelRatio}`);
  }
  expect(backing.width, 'canvas backing width should match document width at this DPR').toBe(
    documentWidth * devicePixelRatio
  );
  expect(backing.height, 'canvas backing height should match document height at this DPR').toBe(
    documentHeight * devicePixelRatio
  );
  expect(backing.data.length, 'canvas backing should contain a complete RGBA buffer').toBe(
    backing.width * backing.height * 4
  );

  const data = new Uint8ClampedArray(documentWidth * documentHeight * 4);
  const offset = Math.floor(devicePixelRatio / 2);
  for (let y = 0; y < documentHeight; y += 1) {
    for (let x = 0; x < documentWidth; x += 1) {
      const sourceIndex = ((y * devicePixelRatio + offset) * backing.width + x * devicePixelRatio + offset) * 4;
      const destinationIndex = (y * documentWidth + x) * 4;
      data.set(backing.data.subarray(sourceIndex, sourceIndex + 4), destinationIndex);
    }
  }
  return { width: documentWidth, height: documentHeight, data };
}

/** Uses the app's document size, not the exported PNG size, to interpret canvas backing pixels. */
async function readWorkspaceDocumentRaster(page: Page, expectedDpr: number): Promise<ImageDataResult> {
  const actualDpr = await page.evaluate(() => window.devicePixelRatio);
  expect(actualDpr, 'the browser should use the requested DPR').toBe(expectedDpr);
  const { width, height } = await readWorkspaceDocumentSize(page);
  const backing = await readWorkspaceRaster(page);
  return downsampleCanvasBacking(backing, width, height, expectedDpr);
}

async function verifyPngRoundTrip(page: Page, testInfo: TestInfo, expectedDpr: number): Promise<void> {
  test.setTimeout(ROUNDTRIP_TEST_TIMEOUT_MS);
  const actualDpr = await page.evaluate(() => window.devicePixelRatio);
  // On the HiDPI project (deviceScaleFactor: 2), all tests run at DPR 2 regardless of test.use().
  // Use the actual DPR for the test logic, but validate it matches expectation on the default project.
  const effectiveDpr = actualDpr === 2 && expectedDpr === 1 ? 2 : expectedDpr;
  if (actualDpr !== expectedDpr && expectedDpr !== 2) {
    test.skip(true, `Test expects DPR ${expectedDpr} but running on DPR ${actualDpr} project`);
  }
  expect(actualDpr, 'the browser should use the requested DPR').toBe(effectiveDpr);

  const canvas = getWorkspaceCanvas(page);
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas not found');

  await clickToolButton(page, 'draw');
  await setForegroundColor(page, STROKE_HEX, true);
  await drawLineFromDocument(page, box, 150, 150, 350, 150);
  await waitForCanvasPixels(page, documentClipInBox(box), hasRedPixels, { description: 'the red stroke' });

  const beforeDocument = await readWorkspaceDocumentRaster(page, effectiveDpr);
  const beforeCapture = await captureCanvasScreenshot(
    page,
    box,
    testInfo,
    `file-roundtrip-before-save-dpr-${expectedDpr}`
  );
  const before = await requireDominantRed(beforeCapture, 'before save');

  await openSaveDialog(page);
  await fillSaveDialog(page, 'roundtrip', PNG_FORMAT.label);

  const saveDialogTitle = page.getByRole('heading', { name: 'Save File As...' });
  await expect(
    saveDialogTitle,
    'the open Save dialog is titled by a heading carrying this accessible name'
  ).toHaveCount(1);
  await expect(saveDialogTitle, 'and that heading is on screen, not merely in the DOM').toBeVisible();

  const download = await submitSaveDialogForDownload(page, PNG_FORMAT);
  const savedPath = path.join(testInfo.outputDir, path.basename(download.suggestedFilename()));
  await download.saveAs(savedPath);
  await expect(saveDialogTitle, 'the Save dialog unmounted once the download completed').toHaveCount(0);
  await expect(saveDialogTitle, 'and that heading is no longer on screen, the dialog fully gone').toBeHidden();
  const savedBytes = await readFile(savedPath);
  expect(savedBytes.byteLength, 'the saved PNG should not be empty').toBeGreaterThan(100);

  const savedDocument = await loadImageData(savedBytes);
  expect(savedDocument.width, 'the exported PNG should retain the app document width').toBe(beforeDocument.width);
  expect(savedDocument.height, 'the exported PNG should retain the app document height').toBe(beforeDocument.height);
  // Draw is rasterized at the workspace backing scale, while PNG export rasterizes its source
  // args in document-resolution pixels. At 2x, sampling one device pixel per document pixel is
  // not an exact comparison of those two rasterization domains at antialiased edges; the exact
  // same-scale preview/commit assertion lives in `check-dpr.spec.ts` and the export round trip
  // below compares exact document pixels before and after import.
  if (effectiveDpr === 1) {
    expectRasterPixelsEqual(
      savedDocument,
      beforeDocument,
      'the saved PNG should preserve every document pixel from the canvas before save'
    );
  }

  await page.reload();
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  expect(await page.evaluate(() => window.devicePixelRatio), 'reloading should retain the configured DPR').toBe(
    effectiveDpr
  );
  const reloadedCapture = await captureCanvasScreenshot(
    page,
    box,
    testInfo,
    `file-roundtrip-after-reload-dpr-${expectedDpr}`
  );
  expect(await hasRedPixels(reloadedCapture), 'reloading should have discarded the drawn stroke').toBe(false);

  await openDocumentViaFileMenu(page, savedPath);
  const reopenedBox = await getWorkspaceCanvas(page).boundingBox();
  if (!reopenedBox) throw new Error('Canvas not found after reopening the saved file');
  await waitForCanvasPixels(page, canvasRedrawClip(reopenedBox), hasRedPixels, {
    description: 'the stroke carried back in by the saved file',
  });

  const afterDocument = await readWorkspaceDocumentRaster(page, effectiveDpr);
  const afterCapture = await captureCanvasScreenshot(
    page,
    reopenedBox,
    testInfo,
    `file-roundtrip-after-reopen-dpr-${expectedDpr}`
  );
  const after = await requireDominantRed(afterCapture, 'after reopening the saved file');
  // The screenshot captures rendered-surface pixels; the exact document-space raster is compared below.
  expect(
    { red: after.red, green: after.green, blue: after.blue },
    'the stroke should come back in the colour it was drawn'
  ).toEqual({ red: before.red, green: before.green, blue: before.blue });
  expect(after.red, 'the reopened stroke should be the red that was drawn').toBeGreaterThan(180);
  expect(after.green, 'the reopened stroke should be the red that was drawn').toBeLessThan(100);
  expect(after.blue, 'the reopened stroke should be the red that was drawn').toBeLessThan(100);
  expectRasterPixelsEqual(afterDocument, savedDocument, 'reopening the saved PNG should restore every document pixel');

  await openSaveDialog(page);
  await fillSaveDialog(page, 'roundtrip-reexport', PNG_FORMAT.label);
  const reExportDialogTitle = page.getByRole('heading', { name: 'Save File As...' });
  await expect(reExportDialogTitle).toBeVisible();
  const reExportDownload = await submitSaveDialogForDownload(page, PNG_FORMAT);
  const reExportPath = path.join(testInfo.outputDir, path.basename(reExportDownload.suggestedFilename()));
  await reExportDownload.saveAs(reExportPath);
  const reExportedDocument = await loadImageData(await readFile(reExportPath));
  expectRasterPixelsEqual(
    reExportedDocument,
    savedDocument,
    'importing and re-exporting the saved PNG should preserve every document pixel'
  );
}

/**
 * Opens `filePath` through the real `File > Open` path.
 *
 * Two things have to be true before the file can be handed over, and neither is
 * optional:
 *
 * - `openLoadImageDialog` stores a resolver and THEN clicks the hidden input
 *   (src/contexts/useFile.tsx:101-107). The input's `change` handler resolves that
 *   promise (src/contexts/useFile.tsx:78-81), and it is the promise's consumer that
 *   calls `setImageFromUpload` (src/components/DesktopHeader/DesktopHeader.tsx:250-251).
 *   Setting the input's files with nobody waiting therefore loads the file and throws
 *   the result away, so the button click is part of the mechanism, not a convenience.
 * - The app starts with a clean blank document. Generic setup can open a fixture directly;
 *   the optional prompt helper is retained for flows that may reach this helper from a
 *   user-created document, which is dirty by default. Guard-specific tests assert the
 *   prompt explicitly before answering it.
 *
 * The answer lands BEFORE the file chooser is awaited, and that ordering is the
 * mechanism: `openLoadImageDialog` is only reached once the guard resolves
 * (`confirmDiscard` at src/components/DesktopHeader/DesktopHeader.tsx:249), so the
 * `filechooser` event registered first is the one the discard releases. Nothing opens a
 * native dialog on this path any more, which is why the `page.reload()` below needs no
 * handler for the app's `beforeunload` guard: with no `dialog` listener registered,
 * Playwright ACCEPTS a `beforeunload` dialog and dismisses every other type
 * (`playwright-core/lib/coreBundle.js`, `DialogManager`'s no-listener branch), so the
 * navigation proceeds. Installing a handler inverts that — `dismiss()` on a `beforeunload`
 * is what refuses the navigation, which is the mechanism `document-dialogs.spec.ts` uses
 * to prove the unload prompt fires at all.
 *
 * The file then arrives through Playwright's `filechooser` event, which is what the
 * programmatic `.click()` on a `display:none` input raises. Verified on this host: the
 * event fires, and `setInputFiles` on the same input is an equivalent second route.
 */
async function openDocumentViaFileMenu(page: Page, filePath: string): Promise<void> {
  const store = page.getByTestId('dev-status-strip');
  const previousDocumentId = await store.getAttribute('data-document-id');
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await acceptDiscardPromptIfPresent(page);
  const fileChooser = await chooser;
  await fileChooser.setFiles(filePath);
  // The chooser resolves long before the file is decoded, and until then the app refuses a tool switch: a Zoom click made
  // here on a slow runner was declined and its toggle never appeared (PEWORK-2112). Wait for the accepted, painted document.
  await expect
    .poll(
      () =>
        page.evaluate((previous) => {
          const id = document.querySelector<HTMLElement>('[data-testid="dev-status-strip"]')?.dataset.documentId;
          const painted = document.querySelector<HTMLElement>('[data-testid="workspace-canvas"]')?.dataset
            .presentationPaintDocumentId;
          return Boolean(id) && id !== previous && painted === id;
        }, previousDocumentId),
      // Longer than the default: a decode slow enough to need this wait can outlast it.
      { message: 'the opened file should become the painted document', timeout: 30_000 }
    )
    .toBe(true);
}

/**
 * Turns the Pixel Grid preference off through the Zoom tool's own toggle and proves that
 * the overlay is gone before any exact-colour read.
 *
 * The Pixel Grid is a view overlay (`pixel-grid-overlay` in `src/components/Main/Main.tsx`),
 * on by default, and it appears above 500% physical magnification. The 64px fixture fits
 * the suite's 974x583 canvas box at 9.11x, so after the open the overlay draws a
 * 0.42-alpha black line on every document-pixel boundary. The fixed sample points fall on
 * those boundaries: 0.25 and 0.75 of 64 are columns 16 and 48, and the 0.5 row is row 32.
 * With the grid on, the radius-2 windows averaged rgb(217, 0, 0) and rgb(0, 0, 217) at DPR 1,
 * while the backing store held the fixture's exact bytes and the canvas box was unchanged
 * by the open. With the grid off, every captured document pixel more than half a document
 * pixel from the split was exact at DPR 1 and 2. Aiming the windows at cell centres is too
 * tight to be reliable: at DPR 1 the grid changed pixels from about 1 CSS px before to
 * 2.4 CSS px after each boundary, which leaves under 6 clean pixels of a 9.11px cell for a
 * 5px window.
 *
 * The overlay is not document pixels, so the preference is switched off for the reads.
 * Selecting the Zoom tool can reflow the options bar, so callers measure the canvas box
 * after this returns.
 */
async function hidePixelGrid(page: Page): Promise<void> {
  await clickToolButton(page, 'zoom');
  await expectToolSelected(page, 'zoom');
  await hidePixelGridOnSelectedZoom(page);
}

/** Switches the already-selected Zoom tool's view preference without selecting the tool again. */
async function hidePixelGridOnSelectedZoom(page: Page): Promise<void> {
  const toggle = page.getByTestId('pixel-grid-toggle');
  await toggle.uncheck();
  await expect(toggle, 'the Pixel Grid preference should be off').not.toBeChecked();
  await expect(
    page.getByTestId('pixel-grid-overlay'),
    'no Pixel Grid lines should cover the document being sampled'
  ).toBeHidden();
}

test.describe('File round trip', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('opens a transparent two-frame GIF with the previous first-frame pixels after Blob URL revocation', async ({
    page,
  }, testInfo) => {
    test.setTimeout(ROUNDTRIP_TEST_TIMEOUT_MS);

    const fixturePath = path.join(testInfo.config.rootDir, 'fixtures/transparent-two-frame.gif');
    const gifBytes = await readFile(fixturePath);
    const dataUrlRaster = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/gif;base64,${base64}`;
      await image.decode();

      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Could not create the GIF baseline canvas');
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
      return { width: canvas.width, height: canvas.height, data: Array.from(pixels.data) };
    }, gifBytes.toString('base64'));
    const firstFrame = expectedTransparentGifFirstFrame();
    const previousPathPixels: ImageDataResult = {
      width: dataUrlRaster.width,
      height: dataUrlRaster.height,
      data: new Uint8ClampedArray(dataUrlRaster.data),
    };
    expectRasterPixelsEqual(previousPathPixels, firstFrame, 'the GIF data-URL control should decode its first frame');

    await page.evaluate(() => {
      const probe = {
        gifCreated: [] as Array<{ url: string; size: number }>,
        gifRevoked: [] as string[],
        dataUrlReads: 0,
      };
      const gifUrls = new Set<string>();
      const createObjectURL = URL.createObjectURL.bind(URL);
      const revokeObjectURL = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (source) => {
        const url = createObjectURL(source);
        if (source instanceof Blob && source.type.toLowerCase() === 'image/gif') {
          gifUrls.add(url);
          probe.gifCreated.push({ url, size: source.size });
        }
        return url;
      };
      URL.revokeObjectURL = (url) => {
        if (gifUrls.has(url)) probe.gifRevoked.push(url);
        revokeObjectURL(url);
      };
      const readAsDataURL = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (blob) {
        if (blob.type.toLowerCase() === 'image/gif') probe.dataUrlReads += 1;
        return readAsDataURL.call(this, blob);
      };
      Object.assign(window, { __gifImportProbe: probe });
    });

    await openDocumentViaFileMenu(page, fixturePath);
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as Window & {
                __gifImportProbe?: { gifCreated: Array<{ url: string; size: number }> };
              }
            ).__gifImportProbe?.gifCreated.length ?? 0
        )
      )
      .toBe(1);
    await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-fit-document-width', '64');
    await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-fit-document-height', '64');

    const importedRaster = await readWorkspaceDocumentRaster(page, await page.evaluate(() => window.devicePixelRatio));
    expectRasterPixelsEqual(
      importedRaster,
      firstFrame,
      'the imported document should match the independently specified GIF first-frame pixels'
    );
    expectRasterPixelsEqual(
      importedRaster,
      previousPathPixels,
      'the object-URL importer should preserve the old data-URL pixels and the first-frame contract'
    );

    const probe = await page.evaluate(
      () =>
        (
          window as Window & {
            __gifImportProbe?: {
              gifCreated: Array<{ url: string; size: number }>;
              gifRevoked: string[];
              dataUrlReads: number;
            };
          }
        ).__gifImportProbe
    );
    expect(probe, 'the GIF URL lifecycle probe should be installed').toBeDefined();
    expect(probe?.gifCreated).toHaveLength(1);
    expect(probe?.gifCreated.at(0)?.size).toBe(gifBytes.byteLength);
    expect(probe?.gifRevoked).toEqual([probe?.gifCreated.at(0)?.url]);
    expect(probe?.dataUrlReads).toBe(0);
  });

  test("opening a file puts that file's own pixels on the canvas", async ({ page }, testInfo) => {
    test.setTimeout(ROUNDTRIP_TEST_TIMEOUT_MS);

    await openDocumentViaFileMenu(page, path.join(testInfo.config.rootDir, FIXTURE_PATH_FROM_ROOT));
    await hidePixelGrid(page);

    // Measured after the open and the tool switch in `hidePixelGrid`, the last two things
    // that could reflow the workspace before the reads.
    const box = await getWorkspaceCanvas(page).boundingBox();
    if (!box) throw new Error('Canvas not found');
    const content = integralClip(documentContentRect(box, FIXTURE_DOCUMENT_SIZE));
    await waitForCanvasPixels(page, content, fixtureHalvesRendered, {
      description: "the fixture's red and blue halves at their exact values",
    });

    const capture = await captureCanvasScreenshot(page, box, testInfo, 'file-roundtrip-opened', content);
    const image = await loadImageData(capture);
    const devicePixelRatio = await page.evaluate(() => window.devicePixelRatio);
    expect(image.width, 'the device-scale content clip should be the whole opened document').toBe(
      content.width * devicePixelRatio
    );
    expect(image.height, 'the device-scale content clip should be the whole opened document').toBe(
      content.height * devicePixelRatio
    );

    // The document's own halves, at four positions that straddle the 32/64 split
    // without landing on it. Exact equality is the assertion: not "reddish", the
    // fixture's own bytes.
    expect(
      isExactly(await sampleFixtureColor(capture, FIXTURE_LEFT_SAMPLE_X, FIXTURE_SAMPLE_Y), FIXTURE_LEFT_RGB),
      'left quarter of the opened document should be exactly rgb(255, 0, 0)'
    ).toBe(true);
    expect(
      isExactly(await sampleFixtureColor(capture, FIXTURE_LEFT_NEAR_SPLIT_X, FIXTURE_SAMPLE_Y), FIXTURE_LEFT_RGB),
      '40% across the opened document should still be exactly rgb(255, 0, 0)'
    ).toBe(true);
    expect(
      isExactly(await sampleFixtureColor(capture, FIXTURE_RIGHT_NEAR_SPLIT_X, FIXTURE_SAMPLE_Y), FIXTURE_RIGHT_RGB),
      '60% across the opened document should already be exactly rgb(0, 0, 255)'
    ).toBe(true);
    expect(
      isExactly(await sampleFixtureColor(capture, FIXTURE_RIGHT_SAMPLE_X, FIXTURE_SAMPLE_Y), FIXTURE_RIGHT_RGB),
      'right quarter of the opened document should be exactly rgb(0, 0, 255)'
    ).toBe(true);

    const split = await measureFixtureSplit(capture);
    expect(
      split,
      `the colour change should sit at the document's midpoint; measured ${split.toFixed(4)} across`
    ).toBeGreaterThan(FIXTURE_SPLIT_BAND.min);
    expect(
      split,
      `the colour change should sit at the document's midpoint; measured ${split.toFixed(4)} across`
    ).toBeLessThan(FIXTURE_SPLIT_BAND.max);
  });

  test('a PNG this app saves re-imports to the same pixels', async ({ page }, testInfo) => {
    await verifyPngRoundTrip(page, testInfo, 1);
  });

  test.describe('at device pixel ratio 2', () => {
    test.use({ deviceScaleFactor: 2 });

    test('a PNG this app saves re-imports to the same pixels', async ({ page }, testInfo) => {
      await verifyPngRoundTrip(page, testInfo, 2);
    });
  });

  test('imported PSD rasters survive replacement and legacy undo/redo', async ({ page }, testInfo) => {
    test.setTimeout(ROUNDTRIP_TEST_TIMEOUT_MS);

    await openDocumentViaFileMenu(page, path.join(testInfo.config.rootDir, FIXTURE_PATH_FROM_ROOT));
    // The Pixel Grid draws on the sampled document-pixel boundaries; see `hidePixelGrid`.
    await hidePixelGrid(page);
    const canvas = getWorkspaceCanvas(page);
    const sourceBox = await canvas.boundingBox();
    if (!sourceBox) throw new Error('Canvas not found after opening the outgoing raster document');
    await waitForCanvasPixels(
      page,
      integralClip(documentContentRect(sourceBox, FIXTURE_DOCUMENT_SIZE)),
      fixtureHalvesRendered,
      { description: 'the outgoing raster document before PSD replacement' }
    );

    const psdPath = testInfo.outputPath('two-layer-owner-lifecycle.psd');
    await mkdir(path.dirname(psdPath), { recursive: true });
    const psd = writePsdBuffer({
      width: FIXTURE_DOCUMENT_SIZE,
      height: FIXTURE_DOCUMENT_SIZE,
      children: [
        solidPsdLayer('Imported green half', 0, IMPORT_PSD_LEFT_RGB),
        solidPsdLayer('Imported blue half', FIXTURE_DOCUMENT_SIZE / 2, IMPORT_PSD_RIGHT_RGB),
      ],
    });
    await writeFile(psdPath, psd);
    await openDocumentViaFileMenu(page, psdPath);

    const importedBox = await canvas.boundingBox();
    if (!importedBox) throw new Error('Canvas not found after importing the layered PSD');
    const importedContent = integralClip(documentContentRect(importedBox, FIXTURE_DOCUMENT_SIZE));
    await waitForCanvasPixels(page, importedContent, importedPsdHalvesRendered, {
      description: 'the two exact raster layers from the replacement PSD',
    });
    const documentDpr = await page.evaluate(() => window.devicePixelRatio);
    const importedRaster = await readWorkspaceDocumentRaster(page, documentDpr);
    expect(importedRaster).toEqual(twoHalfRaster(IMPORT_PSD_LEFT_RGB, IMPORT_PSD_RIGHT_RGB));

    const importedCursor = await canvas.getAttribute('data-presentation-paint-cursor');
    await clickToolButton(page, 'draw');
    await setForegroundColor(page, STROKE_HEX, true);
    await drawLineFromDocument(
      page,
      importedBox,
      42,
      20,
      58,
      20,
      { steps: 12 },
      { width: FIXTURE_DOCUMENT_SIZE, height: FIXTURE_DOCUMENT_SIZE }
    );
    await waitForCanvasPixels(page, importedContent, hasRedPixels, {
      description: 'a committed red stroke on the imported PSD document',
    });
    await expect.poll(() => canvas.getAttribute('data-presentation-paint-cursor')).not.toBe(importedCursor);
    await expect(getUndoButton(page), 'the imported-document edit should be undoable').toBeEnabled();
    const committedCursor = await canvas.getAttribute('data-presentation-paint-cursor');
    const editedRaster = await readWorkspaceDocumentRaster(page, documentDpr);

    await getUndoButton(page).click();
    await expect.poll(() => canvas.getAttribute('data-presentation-paint-cursor')).not.toBe(committedCursor);
    await waitForCanvasPixels(page, importedContent, importedPsdHalvesRendered, {
      description: 'legacy undo should replay both owned PSD raster layers',
    });
    const statusStrip = page.getByTestId('dev-status-strip');
    await expect(statusStrip).toHaveAttribute('data-presentation-status', 'legacy-fallback');
    await expect(statusStrip).toHaveAttribute('data-durable-fallback-reason', 'ownership-unproven');
    expect((await readWorkspaceDocumentRaster(page, documentDpr)).data).toEqual(importedRaster.data);

    await expect(getRedoButton(page), 'undo should leave the imported-document edit redoable').toBeEnabled();
    const undoneCursor = await canvas.getAttribute('data-presentation-paint-cursor');
    await getRedoButton(page).click();
    await expect.poll(() => canvas.getAttribute('data-presentation-paint-cursor')).not.toBe(undoneCursor);
    await waitForCanvasPixels(page, importedContent, hasRedPixels, {
      description: 'legacy redo should restore the edit over both imported PSD layers',
    });
    await expect(statusStrip).toHaveAttribute('data-presentation-status', 'legacy-fallback');
    await expect(statusStrip).toHaveAttribute('data-durable-fallback-reason', 'ownership-unproven');
    expectRasterPixelsEqual(
      await readWorkspaceDocumentRaster(page, documentDpr),
      editedRaster,
      'legacy redo should restore the exact edited document pixels'
    );
  });

  test('the exact pixel oracle detects a translated stroke with unchanged aggregate colour', async () => {
    const makeStroke = (startX: number): ImageDataResult => {
      const width = 6;
      const height = 3;
      const data = new Uint8ClampedArray(width * height * 4);
      for (let pixel = 0; pixel < width * height; pixel += 1) data[pixel * 4 + 3] = 255;
      for (let x = startX; x < startX + 3; x += 1) {
        const index = (width + x) * 4;
        data.set([255, 0, 0, 255], index);
      }
      return { width, height, data };
    };
    const original = makeStroke(1);
    const translated = makeStroke(2);

    expect(await dominantRed(translated)).toEqual(await dominantRed(original));
    expect(() => expectRasterPixelsEqual(translated, original, 'translated-stroke control')).toThrow(
      'translated-stroke control: first mismatch at (1, 1) red; expected 255'
    );
  });

  test('an app-generated flattened SVG reopens to the same pixels', async ({ page }, testInfo) => {
    test.setTimeout(ROUNDTRIP_TEST_TIMEOUT_MS);

    await openDocumentViaFileMenu(page, path.join(testInfo.config.rootDir, FIXTURE_PATH_FROM_ROOT));
    // The Pixel Grid draws on the sampled document-pixel boundaries; see `hidePixelGrid`.
    await hidePixelGrid(page);
    const canvas = getWorkspaceCanvas(page);
    const sourceBox = await canvas.boundingBox();
    if (!sourceBox) throw new Error('Canvas not found after opening the source fixture');
    const sourceContent = integralClip(documentContentRect(sourceBox, FIXTURE_DOCUMENT_SIZE));
    await waitForCanvasPixels(page, canvasRedrawClip(sourceContent), fixtureHalvesRendered, {
      description: 'source fixture pixels before SVG export',
    });
    const sourceCapture = await captureCanvasScreenshot(
      page,
      sourceBox,
      testInfo,
      'svg-roundtrip-source',
      sourceContent
    );
    const sourcePixels = await loadImageData(sourceCapture);

    await openSaveDialog(page);
    await fillSaveDialog(page, 'svg-roundtrip', SVG_FORMAT.label);
    const download = await submitSaveDialogForDownload(page, SVG_FORMAT);
    const savedPath = path.join(testInfo.outputDir, path.basename(download.suggestedFilename()));
    await download.saveAs(savedPath);

    const svg = await readFile(savedPath, 'utf8');
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">');
    const embeddedPng = /<image href="data:image\/png;base64,([^"\s]+)" width="64" height="64" \/>/.exec(svg)?.[1];
    expect(embeddedPng, 'the app export should have one canonical flattened PNG').toBeDefined();
    const pngBytes = Buffer.from(embeddedPng!, 'base64');
    expect([...pngBytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(pngBytes.readUInt32BE(16), 'the embedded PNG width should match the document').toBe(64);
    expect(pngBytes.readUInt32BE(20), 'the embedded PNG height should match the document').toBe(64);

    await page.reload();
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openDocumentViaFileMenu(page, savedPath);

    await expect(page.getByTestId('footer-dimensions')).toHaveText('Dimensions: 64 × 64 px');
    await hidePixelGrid(page);
    const reopenedCanvas = getWorkspaceCanvas(page);
    const reopenedBox = await reopenedCanvas.boundingBox();
    if (!reopenedBox) throw new Error('Canvas not found after reopening the flattened SVG');
    const reopenedContent = integralClip(documentContentRect(reopenedBox, FIXTURE_DOCUMENT_SIZE));
    await waitForCanvasPixels(page, canvasRedrawClip(reopenedContent), fixtureHalvesRendered, {
      description: 'the source fixture pixels reopened from SVG',
    });

    const reopened = await captureCanvasScreenshot(
      page,
      reopenedBox,
      testInfo,
      'svg-roundtrip-reopened',
      reopenedContent
    );
    const reopenedPixels = await loadImageData(reopened);
    expect(reopenedPixels.width).toBe(sourcePixels.width);
    expect(reopenedPixels.height).toBe(sourcePixels.height);
    expect(reopenedPixels.data).toEqual(sourcePixels.data);
    expect(
      isExactly(await sampleFixtureColor(reopened, FIXTURE_LEFT_SAMPLE_X, FIXTURE_SAMPLE_Y), FIXTURE_LEFT_RGB)
    ).toBe(true);
    expect(
      isExactly(await sampleFixtureColor(reopened, FIXTURE_RIGHT_SAMPLE_X, FIXTURE_SAMPLE_Y), FIXTURE_RIGHT_RGB)
    ).toBe(true);
    expect(await measureFixtureSplit(reopened)).toBeGreaterThan(FIXTURE_SPLIT_BAND.min);
    expect(await measureFixtureSplit(reopened)).toBeLessThan(FIXTURE_SPLIT_BAND.max);
  });

  test('the open input accepts every format loadDocumentFile can open', async ({ page }) => {
    test.setTimeout(ROUNDTRIP_TEST_TIMEOUT_MS);

    const input = page.getByTestId('file-open-input');
    await expect(input).toHaveCount(1);
    await expect(input).toHaveAttribute('type', 'file');
    const accept = (await input.getAttribute('accept')) ?? '';

    /**
     * Every extension `loadDocumentFile` (src/contexts/image-load-save-utils.ts:68-97)
     * can open, with the line of the branch that claims it. `image/*` in the table means
     * the branch matches on a MIME type or a magic signature rather than a suffix, so the
     * picker covers it through the wildcard rather than through a named extension.
     */
    const supported: ReadonlyArray<{ extension: string; branch: string; wildcardOnly: boolean }> = [
      {
        extension: '.psd',
        branch: 'image-load-save-utils.ts:70 (PSD, `8BPS` / image/vnd.adobe.photoshop)',
        wildcardOnly: false,
      },
      { extension: '.tif', branch: 'image-load-save-utils.ts:74 (TIFF, via isTiffFile)', wildcardOnly: false },
      { extension: '.tiff', branch: 'image-load-save-utils.ts:74 (TIFF, via isTiffFile)', wildcardOnly: false },
      { extension: '.bmp', branch: 'image-load-save-utils.ts:78 (BMP, via isBmpFile)', wildcardOnly: false },
      { extension: '.avif', branch: 'image-load-save-utils.ts:82 (AVIF, via isAvifFile)', wildcardOnly: false },
      { extension: '.ico', branch: 'image-load-save-utils.ts:86 (ICO, via isIcoFile)', wildcardOnly: false },
      { extension: '.gif', branch: 'image-load-save-utils.ts:90 (GIF, via isGifFile)', wildcardOnly: false },
      { extension: '.svg', branch: 'image-load-save-utils.ts:93 (SVG, via isSvgFile)', wildcardOnly: false },
      // The fallback at :96 reaches `loadImageFile`, which accepts anything whose type
      // starts with `image/`, or whose name matches BROWSER_IMAGE_EXTENSIONS
      // (image-load-save-utils.ts:7). Nothing in that list is named in `accept`, so the
      // picker reaches them through `image/*` alone - which is why it has to be there.
      {
        extension: '.png',
        branch: 'image-load-save-utils.ts:96 fallback + :7 BROWSER_IMAGE_EXTENSIONS',
        wildcardOnly: true,
      },
      {
        extension: '.jpg',
        branch: 'image-load-save-utils.ts:96 fallback + :7 BROWSER_IMAGE_EXTENSIONS',
        wildcardOnly: true,
      },
      {
        extension: '.jpeg',
        branch: 'image-load-save-utils.ts:96 fallback + :7 BROWSER_IMAGE_EXTENSIONS',
        wildcardOnly: true,
      },
      {
        extension: '.webp',
        branch: 'image-load-save-utils.ts:96 fallback + :7 BROWSER_IMAGE_EXTENSIONS',
        wildcardOnly: true,
      },
    ];

    // `accept` is a comma-separated list of exact extensions, MIME types and wildcards.
    const tokens = accept
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token.length > 0);
    expect(tokens.length, `accept should be a non-empty list, got ${JSON.stringify(accept)}`).toBeGreaterThan(0);

    for (const { extension, branch, wildcardOnly } of supported) {
      if (wildcardOnly) {
        // Nothing in the fallback's suffix list is named in `accept`, so the picker
        // reaches these through the wildcard and only through the wildcard. A
        // picker that listed every exotic suffix but not `image/*` would hide the
        // formats most people actually open.
        expect(
          tokens,
          `${extension} is only reachable through a wildcard and ${branch} is the branch that opens it`
        ).toContain('image/*');
      } else {
        expect(tokens, `accept is missing ${extension}, which ${branch} can open`).toContain(extension);
      }
    }

    // The other direction: a suffix the picker offers that the app cannot open is a
    // filter that lies to the user. Every non-wildcard token must be claimed by a branch.
    const claimed = new Set(supported.map(({ extension }) => extension));
    for (const token of tokens) {
      if (token.includes('/')) continue;
      expect(claimed.has(token), `accept offers ${token}, which no loadDocumentFile branch opens`).toBe(true);
    }
  });
});

test('dirty File Open preserves the document on cancel and opens the selected file on discard', async ({
  page,
}, testInfo) => {
  await page.addInitScript((heldWidth) => {
    let releaseDecode!: () => void;
    const decodeGate = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });
    const probe: FileRoundTripOpenProbe = { heldDecodeCount: 0, release: releaseDecode };
    (window as FileRoundTripOpenWindow).__fileRoundTripOpenProbe = probe;
    const createImageBitmap = window.createImageBitmap.bind(window);
    window.createImageBitmap = (async (...args: Parameters<typeof createImageBitmap>) => {
      const source = args[0];
      if (source instanceof HTMLImageElement && source.naturalWidth === heldWidth) {
        probe.heldDecodeCount += 1;
        await decodeGate;
      }
      return createImageBitmap(...args);
    }) as typeof window.createImageBitmap;
  }, FIXTURE_DOCUMENT_SIZE);

  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas not found');
  const cleanBefore = await readWorkspaceDocumentRaster(page, await page.evaluate(() => window.devicePixelRatio));
  expect(await hasRedPixels(cleanBefore)).toBe(false);
  await expect(getUndoButton(page)).toBeDisabled();
  await expect(getRedoButton(page)).toBeDisabled();
  const cleanHistoryCursor = await canvas.getAttribute('data-presentation-paint-cursor');
  if (cleanHistoryCursor === null) throw new Error('the clean document has no published paint-history cursor');
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, STROKE_HEX, true);
  await drawLineFromDocument(page, box, 150, 150, 350, 150);
  const clip = documentClipInBox(box);
  await waitForCanvasPixels(page, clip, hasRedPixels, { description: 'the dirty red stroke' });
  const photoTabs = page.getByRole('tablist', { name: 'Open photos' }).getByRole('tab');
  expect(await photoTabs.count()).toBeLessThanOrEqual(1);
  await expect(getUndoButton(page)).toBeEnabled();
  await expect(getRedoButton(page)).toBeDisabled();
  const dirtyHistoryCursor = await canvas.getAttribute('data-presentation-paint-cursor');
  if (dirtyHistoryCursor === null) throw new Error('the dirty document has no published paint-history cursor');
  expect(dirtyHistoryCursor).not.toBe(cleanHistoryCursor);
  const before = await readWorkspaceDocumentRaster(page, await page.evaluate(() => window.devicePixelRatio));
  expect(Buffer.from(before.data).equals(Buffer.from(cleanBefore.data))).toBe(false);
  expect(await hasRedPixels(before)).toBe(true);

  let choosers = 0;
  page.on('filechooser', () => {
    choosers += 1;
  });
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expect(discardPromptMessage(page)).toHaveText('Discard unsaved changes and open another file?');
  expect(choosers).toBe(0);
  await declineDiscardPrompt(page);
  expect(choosers).toBe(0);
  expect(await photoTabs.count()).toBeLessThanOrEqual(1);
  await expect(getUndoButton(page)).toBeEnabled();
  await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', dirtyHistoryCursor);
  const after = await readWorkspaceDocumentRaster(page, await page.evaluate(() => window.devicePixelRatio));
  expect(after.width).toBe(before.width);
  expect(after.height).toBe(before.height);
  expect(Buffer.from(after.data)).toEqual(Buffer.from(before.data));

  // Exercise the preserved history entry, rather than only checking that Undo remains enabled.
  // Undo must remove this exact stroke, and Redo must restore the exact dirty raster.
  await getUndoButton(page).click();
  await expect(getUndoButton(page)).toBeDisabled();
  await expect(getRedoButton(page)).toBeEnabled();
  await expect
    .poll(async () => {
      const undone = await readWorkspaceDocumentRaster(page, await page.evaluate(() => window.devicePixelRatio));
      return (
        undone.width === cleanBefore.width &&
        undone.height === cleanBefore.height &&
        Buffer.from(undone.data).equals(Buffer.from(cleanBefore.data))
      );
    })
    .toBe(true);
  await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', cleanHistoryCursor);
  await getRedoButton(page).click();
  await expect(getUndoButton(page)).toBeEnabled();
  await expect(getRedoButton(page)).toBeDisabled();
  await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', dirtyHistoryCursor);
  await expect
    .poll(async () => {
      const redone = await readWorkspaceDocumentRaster(page, await page.evaluate(() => window.devicePixelRatio));
      return (
        redone.width === before.width &&
        redone.height === before.height &&
        Buffer.from(redone.data).equals(Buffer.from(before.data))
      );
    })
    .toBe(true);

  const dirtyPaintDocumentId = await canvas.getAttribute('data-presentation-paint-document-id');
  if (!dirtyPaintDocumentId) throw new Error('the dirty document has no accepted paint identity');

  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expect(discardPromptMessage(page)).toBeVisible();
  expect(choosers).toBe(0);
  await acceptDiscardPrompt(page);

  try {
    await (await chooser).setFiles(path.join(testInfo.config.rootDir, FIXTURE_PATH_FROM_ROOT));
    expect(choosers).toBe(1);
    await expect
      .poll(
        () => page.evaluate(() => (window as FileRoundTripOpenWindow).__fileRoundTripOpenProbe?.heldDecodeCount ?? 0),
        { message: 'the selected 64x64 image decode should be held before the tool-switch attempt' }
      )
      .toBe(1);

    // The dirty document stays the accepted presentation while the selected file's native decode is held.
    await expect(canvas).toHaveAttribute('data-presentation-paint-document-id', dirtyPaintDocumentId);
    await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', dirtyHistoryCursor);
    await expect(getUndoButton(page)).toBeEnabled();
    expect(
      await Buffer.from(
        (await readWorkspaceDocumentRaster(page, await page.evaluate(() => window.devicePixelRatio))).data
      ).equals(Buffer.from(before.data))
    ).toBe(true);

    // A real toolbar click during decode is refused. The existing Draw controls and document remain usable,
    // and Zoom's options are absent until the replacement has been accepted and painted.
    await clickToolButton(page, 'zoom');
    await expect(page.getByTestId('tool-button-draw')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#size-slider')).toBeVisible();
    await expect(page.getByTestId('pixel-grid-toggle')).toHaveCount(0);
    await expect(page.getByTestId('file-open-notice')).toBeVisible();
    await expect(canvas).toHaveAttribute('data-presentation-paint-document-id', dirtyPaintDocumentId);
    await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', dirtyHistoryCursor);
    await expect(getUndoButton(page)).toBeEnabled();
    await expect(getRedoButton(page)).toBeDisabled();
    const stillDirty = await readWorkspaceDocumentRaster(page, await page.evaluate(() => window.devicePixelRatio));
    expect(stillDirty.data).toEqual(before.data);
  } finally {
    await page.evaluate(() => (window as FileRoundTripOpenWindow).__fileRoundTripOpenProbe?.release());
  }

  const expectedFixtureRaster = twoHalfRaster(FIXTURE_LEFT_RGB, FIXTURE_RIGHT_RGB);
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  let replacementPaintDocumentId: string | null = null;
  await expect
    .poll(
      async () => {
        const snapshot = await page.evaluate(
          ({ previousDocumentId, width, height, dpr: expectedDpr }): FileRoundTripOpenSnapshot => {
            const workspace = document.querySelector<HTMLElement>('[data-testid="workspace-container"]');
            const workspaceCanvas = workspace?.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]');
            const store = document.querySelector<HTMLElement>('[data-testid="dev-status-strip"]');
            if (!workspace || !workspaceCanvas || !store)
              return { state: 'pending', detail: 'the workspace identity is unavailable' };

            const documentId = store.dataset.documentId;
            const paintDocumentId = workspaceCanvas.dataset.presentationPaintDocumentId;
            const paintSource = workspaceCanvas.dataset.presentationPaintSource;
            if (
              !documentId ||
              documentId === previousDocumentId ||
              paintDocumentId !== documentId ||
              (paintSource !== 'legacy' && paintSource !== 'durable') ||
              workspaceCanvas.width !== width * expectedDpr ||
              workspaceCanvas.height !== height * expectedDpr
            ) {
              return {
                state: 'pending',
                detail: `store=${documentId ?? '?'} paint=${paintDocumentId ?? '?'} source=${paintSource ?? '?'} backing=${workspaceCanvas.width}x${workspaceCanvas.height}`,
              };
            }
            return { state: 'ready', documentId, dataUrl: workspaceCanvas.toDataURL('image/png') };
          },
          { previousDocumentId: dirtyPaintDocumentId, width: FIXTURE_DOCUMENT_SIZE, height: FIXTURE_DOCUMENT_SIZE, dpr }
        );
        if (snapshot.state === 'pending') return snapshot.detail;

        const backing = await decodeWorkspaceRaster(snapshot.dataUrl);
        const openedRaster = downsampleCanvasBacking(
          backing,
          expectedFixtureRaster.width,
          expectedFixtureRaster.height,
          dpr
        );
        expectRasterPixelsEqual(openedRaster, expectedFixtureRaster, 'the accepted replacement before selecting Zoom');
        replacementPaintDocumentId = snapshot.documentId;
        return 'ready';
      },
      { message: 'the new Store document and its complete exact canvas paint to agree before selecting Zoom' }
    )
    .toBe('ready');
  if (replacementPaintDocumentId === null || replacementPaintDocumentId === dirtyPaintDocumentId) {
    throw new Error('the replacement did not publish a new accepted paint identity');
  }
  await expect(page.getByTestId('footer-dimensions')).toHaveText('Dimensions: 64 × 64 px');

  // This is the one fresh Zoom click: it occurs only after the accepted document ID, backing size and exact pixels agree.
  await clickToolButton(page, 'zoom');
  await expect(page.getByTestId('pixel-grid-toggle')).toBeVisible();
  await hidePixelGridOnSelectedZoom(page);
  const openedBox = await canvas.boundingBox();
  if (!openedBox) throw new Error('Canvas not found after opening');
  await waitForCanvasPixels(
    page,
    integralClip(documentContentRect(openedBox, FIXTURE_DOCUMENT_SIZE)),
    fixtureHalvesRendered,
    { description: 'the selected fixture replacing the dirty document' }
  );
  // The `data-fit-*` attributes are written by the active tool, and Open leaves Zoom active, which writes none. A
  // tool that writes them makes them describe the opened document; without one they keep the previous size.
  await clickToolButton(page, 'draw');

  await expect
    .poll(async () => {
      const snapshot = await readReplacementWorkspaceRaster(page, {
        width: expectedFixtureRaster.width,
        height: expectedFixtureRaster.height,
        dpr,
        previousPaintCursor: dirtyHistoryCursor,
      });
      if (snapshot.state === 'pending') return snapshot.detail;
      const openedRaster = downsampleCanvasBacking(
        await decodeWorkspaceRaster(snapshot.dataUrl),
        expectedFixtureRaster.width,
        expectedFixtureRaster.height,
        dpr
      );
      expectRasterPixelsEqual(openedRaster, expectedFixtureRaster, 'the selected fixture after discard');
      return 'ready';
    })
    .toBe('ready');

  expect(await photoTabs.count()).toBeLessThanOrEqual(1);
  await expect(getUndoButton(page)).toBeDisabled();
  await expect(getRedoButton(page)).toBeDisabled();

  const cleanChooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await cleanChooser;
  expect(choosers).toBe(2);
  await expectNoDiscardPrompt(page);
});

test('dirty Open raster read waits for one coherent paint at the target size', async ({ page }, testInfo) => {
  const dpr = testInfo.project.use.deviceScaleFactor ?? 1;
  const expected = { width: 64, height: 64, dpr, previousPaintCursor: '1' };
  await page.setContent(`
    <main data-testid="workspace-container" data-fit-document-width="800" data-fit-document-height="600">
      <canvas data-testid="workspace-canvas" width="${64 * dpr}" height="${64 * dpr}"
        data-presentation-paint-source="legacy" data-presentation-paint-cursor="1"></canvas>
    </main>`);

  const workspace = page.getByTestId('workspace-container');
  const canvas = getWorkspaceCanvas(page);
  await expect(readWorkspaceDocumentRaster(page, dpr)).rejects.toThrow(
    'canvas backing width should match document width'
  );
  expect(await readReplacementWorkspaceRaster(page, expected)).toMatchObject({
    state: 'pending',
    detail: expect.stringContaining('document 800x600'),
  });

  await workspace.evaluate((element) => {
    element.setAttribute('data-fit-document-width', '64');
    element.setAttribute('data-fit-document-height', '64');
  });
  await canvas.evaluate((element, width) => ((element as HTMLCanvasElement).width = width), 800 * dpr);
  expect(await readReplacementWorkspaceRaster(page, expected)).toMatchObject({
    state: 'pending',
    detail: expect.stringContaining(`backing ${800 * dpr}x${64 * dpr}`),
  });

  await canvas.evaluate((element, width) => ((element as HTMLCanvasElement).width = width), 64 * dpr);
  expect(await readReplacementWorkspaceRaster(page, expected)).toMatchObject({
    state: 'pending',
    detail: expect.stringContaining('paint legacy at cursor 1'),
  });

  await canvas.evaluate((element) => {
    const surface = element as HTMLCanvasElement;
    const context = surface.getContext('2d');
    if (!context) throw new Error('The control canvas has no 2D context');
    context.fillStyle = '#ff0000';
    context.fillRect(0, 0, surface.width / 2, surface.height);
    context.fillStyle = '#0000ff';
    context.fillRect(surface.width / 2, 0, surface.width / 2, surface.height);
    surface.dataset.presentationPaintCursor = '0';
  });
  const sample = await readReplacementWorkspaceRaster(page, expected);
  if (sample.state !== 'ready') throw new Error(sample.detail);
  expectRasterPixelsEqual(
    downsampleCanvasBacking(await decodeWorkspaceRaster(sample.dataUrl), expected.width, expected.height, expected.dpr),
    twoHalfRaster(FIXTURE_LEFT_RGB, FIXTURE_RIGHT_RGB),
    'the settled geometry control'
  );
});
