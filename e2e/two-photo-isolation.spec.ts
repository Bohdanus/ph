import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { initializeCanvas, readPsd, writePsdBuffer } from 'ag-psd';
import {
  drawLineFromDocument,
  getWorkspaceCanvas,
  loadImageData,
  type ImageDataResult,
} from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { acceptDiscardPrompt, acceptDiscardPromptIfPresent, expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getUndoButton } from './helpers/history-helpers';
import { INTEGRATION_TEST_TIMEOUT_MS } from './export/helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * The two-photo oracle for multi-image editing (PEWORK-572, R1B).
 *
 * WHAT IT IS. A test-only companion to `file-roundtrip.spec.ts`. It builds two synthetic photos that a
 * session-mixing bug cannot tell apart by their NAME or SIZE, only by their content: both files are called
 * `photo.psd`, both are 64x64, both carry two layers, and every layer name and every RGB value differs (alpha is opaque in both). Each
 * photo then gets its own distinct known edit. The expected pixels and layer names are computed here from the
 * construction parameters, never read back from the app, so the oracle cannot agree with a wrong app by
 * construction.
 *
 * WHAT IT CHECKS TODAY. The editor holds one document, so the real control is SEQUENTIAL open: open A, compare
 * pixels and layer names, edit, undo, then open B over it and compare again. After the open of B nothing of A may
 * remain (pixels, layer names, undo availability), and an undo on B must change B only.
 *
 * PIXEL READS. They come from the canvas backing store (`toDataURL`), not from a screenshot, so the Pixel Grid
 * overlay (a separate element) is not in them and needs no handling here.
 *
 * WHAT IT IS NOT. It does not model sessions, flip a flag, or invent screenshots. When a second document can be
 * open at once, the same fixture and the same `expectDocument` comparison are the oracle for it: A must still equal
 * A after B was opened and edited, and the checks in this file stay valid as the single-document special case.
 */

const DOCUMENT_SIZE = 64;
const SAME_BASENAME = 'photo.psd';
/** Largest per-channel distance from the stroke colour for a changed pixel to count as the stroke's core. */
const STROKE_CORE_DISTANCE = 40;

type Rgb = { red: number; green: number; blue: number };

type Photo = {
  /** A label used only in assertion messages. */
  label: string;
  /** Layer names, in the order the PSD lists them: first is the left half, second the right half. */
  leftLayerName: string;
  rightLayerName: string;
  left: Rgb;
  right: Rgb;
  /** The distinct edit this photo receives: a horizontal stroke from (fromX, y) to (toX, y). */
  edit: { strokeHex: string; stroke: Rgb; fromX: number; toX: number; y: number };
};

const PHOTO_A: Photo = {
  label: 'A',
  leftLayerName: 'A left layer',
  rightLayerName: 'A right layer',
  left: { red: 23, green: 167, blue: 71 },
  right: { red: 179, green: 61, blue: 137 },
  edit: { strokeHex: '#ff0000', stroke: { red: 255, green: 0, blue: 0 }, fromX: 42, toX: 58, y: 20 },
};

const PHOTO_B: Photo = {
  label: 'B',
  leftLayerName: 'B left layer',
  rightLayerName: 'B right layer',
  left: { red: 211, green: 99, blue: 5 },
  right: { red: 8, green: 142, blue: 230 },
  edit: { strokeHex: '#ffff00', stroke: { red: 255, green: 255, blue: 0 }, fromX: 6, toX: 22, y: 44 },
};

function solidPsdLayer(name: string, left: number, color: Rgb) {
  const width = DOCUMENT_SIZE / 2;
  const height = DOCUMENT_SIZE;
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

/** Writes the photo as `<output>/<folder>/photo.psd`, so two photos share a basename but not a directory. */
async function writePhoto(testInfo: TestInfo, folder: string, photo: Photo): Promise<string> {
  const filePath = testInfo.outputPath(folder, SAME_BASENAME);
  await mkdir(path.dirname(filePath), { recursive: true });
  const psd = writePsdBuffer({
    width: DOCUMENT_SIZE,
    height: DOCUMENT_SIZE,
    children: [
      solidPsdLayer(photo.leftLayerName, 0, photo.left),
      solidPsdLayer(photo.rightLayerName, DOCUMENT_SIZE / 2, photo.right),
    ],
  });
  await writeFile(filePath, psd);
  return filePath;
}

/** The exact document pixels the photo has when freshly opened, derived from its construction parameters. */
function expectedPixels(photo: Photo): ImageDataResult {
  const data = new Uint8ClampedArray(DOCUMENT_SIZE * DOCUMENT_SIZE * 4);
  for (let y = 0; y < DOCUMENT_SIZE; y += 1) {
    for (let x = 0; x < DOCUMENT_SIZE; x += 1) {
      const color = x < DOCUMENT_SIZE / 2 ? photo.left : photo.right;
      data.set([color.red, color.green, color.blue, 255], (y * DOCUMENT_SIZE + x) * 4);
    }
  }
  return { width: DOCUMENT_SIZE, height: DOCUMENT_SIZE, data };
}

/** Any size, length or channel mismatch other than a byte difference returns this, so it can never equal -1. */
const SHAPE_MISMATCH = -2;
/** The brush's reach, in document pixels, around the stroke segment: nothing farther away may change. */
const STROKE_REACH = 6;
/** One timeout for every canvas and panel wait. */
const SETTLE_TIMEOUT_MS = 15_000;

/** Index of the first differing byte, -1 when byte-identical, SHAPE_MISMATCH when the rasters are not comparable. */
function firstDifference(actual: ImageDataResult, expected: ImageDataResult): number {
  if (actual.width !== expected.width || actual.height !== expected.height) return SHAPE_MISMATCH;
  if (actual.data.length !== expected.data.length) return SHAPE_MISMATCH;
  for (let index = 0; index < expected.data.length; index += 1) {
    if (actual.data[index] !== expected.data[index]) return index;
  }
  return -1;
}

function describeDifference(index: number, expected: ImageDataResult): string {
  if (index === -1) return 'identical';
  if (index === SHAPE_MISMATCH) return 'size or length mismatch';
  const pixel = Math.floor(index / 4);
  return `first difference at (${pixel % expected.width}, ${Math.floor(pixel / expected.width)}) channel ${index % 4}`;
}

/** Downsamples the canvas backing store to one RGBA value per document pixel; a wrong-sized canvas is returned as is. */
async function readDocument(page: Page, dpr: number): Promise<ImageDataResult> {
  const dataUrl = await getWorkspaceCanvas(page).evaluate((canvas) =>
    (canvas as HTMLCanvasElement).toDataURL('image/png')
  );
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('The workspace canvas did not return a base64 PNG');
  const backing = await loadImageData(Buffer.from(match[1], 'base64'));
  if (backing.width !== DOCUMENT_SIZE * dpr || backing.height !== DOCUMENT_SIZE * dpr) {
    // Not the document yet (a previous frame or another size): the caller sees a shape mismatch, never a match.
    return { width: backing.width, height: backing.height, data: backing.data };
  }
  const data = new Uint8ClampedArray(DOCUMENT_SIZE * DOCUMENT_SIZE * 4);
  const offset = Math.floor(dpr / 2);
  for (let y = 0; y < DOCUMENT_SIZE; y += 1) {
    for (let x = 0; x < DOCUMENT_SIZE; x += 1) {
      const source = ((y * dpr + offset) * backing.width + x * dpr + offset) * 4;
      data.set(backing.data.subarray(source, source + 4), (y * DOCUMENT_SIZE + x) * 4);
    }
  }
  return { width: DOCUMENT_SIZE, height: DOCUMENT_SIZE, data };
}

/** The device pixel ratio must be a positive integer; a configuration error fails at once, not after a poll. */
async function integerDpr(page: Page): Promise<number> {
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  if (!Number.isInteger(dpr) || dpr < 1) throw new Error(`Expected an integer device pixel ratio, received ${dpr}`);
  return dpr;
}

async function openViaFileMenu(page: Page, filePath: string, prompt: 'none' | 'required' | 'either'): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  if (prompt === 'none') await expectNoDiscardPrompt(page);
  else if (prompt === 'required') await acceptDiscardPrompt(page);
  else await acceptDiscardPromptIfPresent(page);
  const fileChooser = await chooser;
  await fileChooser.setFiles(filePath);
}

/** The layers panel's names in the panel's own order (top first). */
async function layerNames(page: Page): Promise<string[]> {
  return (await page.getByTestId('layer-name').allTextContents()).map((name) => name.trim());
}

/** Waits until the canvas shows exactly `expected`; on failure the message names the first difference and any error. */
async function expectDocument(page: Page, expected: ImageDataResult, label: string): Promise<void> {
  const dpr = await integerDpr(page);
  let last = SHAPE_MISMATCH;
  let lastError = '';
  await expect
    .poll(
      async () => {
        try {
          last = firstDifference(await readDocument(page, dpr), expected);
          lastError = '';
        } catch (error) {
          last = SHAPE_MISMATCH;
          lastError = error instanceof Error ? error.message : String(error);
        }
        return last;
      },
      { message: `${label}: the canvas should show exactly the expected pixels`, timeout: SETTLE_TIMEOUT_MS }
    )
    .toBe(-1)
    .catch((failure: unknown) => {
      throw new Error(
        `${label}: ${describeDifference(last, expected)}${lastError ? `; last error: ${lastError}` : ''}`,
        {
          cause: failure,
        }
      );
    });
}

/**
 * The panel lists a PSD's layers top first, and ag-psd writes `children` bottom first, so the right-half layer
 * (written second) is on top. The order is part of the oracle: a swapped or stale panel fails here.
 */
async function expectLayerNames(page: Page, photo: Photo): Promise<void> {
  await expect
    .poll(() => layerNames(page), {
      message: `photo ${photo.label}: the layers panel names its own layers, top first`,
      timeout: SETTLE_TIMEOUT_MS,
    })
    .toEqual([photo.rightLayerName, photo.leftLayerName]);
}

/** A raster is "settled" once two consecutive reads are byte-identical and comparable. */
async function settledRaster(page: Page, dpr: number): Promise<ImageDataResult> {
  let previous = await readDocument(page, dpr);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await page.waitForTimeout(100);
    const next = await readDocument(page, dpr);
    if (firstDifference(next, previous) === -1 && next.width === DOCUMENT_SIZE) return next;
    previous = next;
  }
  throw new Error('The canvas never settled to two identical reads');
}

/**
 * Applies the photo's own stroke and returns the settled raster it produced. Checks, from the construction
 * parameters: the stroke's core colour on every pixel of the run's middle, and every pixel farther than the
 * brush's reach from the segment byte-identical to the raster before.
 */
async function applyEdit(page: Page, photo: Photo, before: ImageDataResult): Promise<ImageDataResult> {
  const dpr = await integerDpr(page);
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The canvas has no bounding box before the edit');
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, photo.edit.strokeHex, true);
  await drawLineFromDocument(
    page,
    box,
    photo.edit.fromX,
    photo.edit.y,
    photo.edit.toX,
    photo.edit.y,
    { steps: 12 },
    { width: DOCUMENT_SIZE, height: DOCUMENT_SIZE }
  );
  await expect(getUndoButton(page), `photo ${photo.label}: the stroke should be a history entry`).toBeEnabled();
  const edited = await settledRaster(page, dpr);
  expect(
    firstDifference(edited, before),
    `photo ${photo.label}: the stroke should change the document`
  ).toBeGreaterThanOrEqual(0);

  const { fromX, toX, y, stroke } = photo.edit;
  for (let pixel = 0; pixel < DOCUMENT_SIZE * DOCUMENT_SIZE; pixel += 1) {
    const at = pixel * 4;
    const px = pixel % DOCUMENT_SIZE;
    const py = Math.floor(pixel / DOCUMENT_SIZE);
    const nearSegment = Math.abs(py - y) <= STROKE_REACH && px >= fromX - STROKE_REACH && px <= toX + STROKE_REACH;
    if (!nearSegment) {
      expect(
        [edited.data[at], edited.data[at + 1], edited.data[at + 2], edited.data[at + 3]],
        `photo ${photo.label}: pixel (${px}, ${py}) must be untouched by the stroke`
      ).toEqual([before.data[at], before.data[at + 1], before.data[at + 2], before.data[at + 3]]);
    }
  }
  for (let px = fromX + 3; px <= toX - 3; px += 1) {
    const at = (y * DOCUMENT_SIZE + px) * 4;
    for (const [channel, value] of [stroke.red, stroke.green, stroke.blue].entries()) {
      expect(
        Math.abs(edited.data[at + channel] - value),
        `photo ${photo.label}: the stroke's core at (${px}, ${y}) channel ${channel}`
      ).toBeLessThanOrEqual(STROKE_CORE_DISTANCE);
    }
  }
  return edited;
}

test.describe('Two photos, content-only oracle', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('the written fixture files are what the oracle says: shared basename and size, different layers and RGB', async ({
    browserName: _browser,
  }, testInfo) => {
    const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
    const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
    expect(path.basename(pathA)).toBe(path.basename(pathB));
    expect(pathA).not.toBe(pathB);
    const names = new Set<string>();
    for (const [filePath, photo] of [
      [pathA, PHOTO_A],
      [pathB, PHOTO_B],
    ] as const) {
      // Node has no canvas: ag-psd is told to hand back plain pixel buffers, and a canvas request is a failure.
      initializeCanvas(
        () => {
          throw new Error('A canvas was requested; the PSD should be read as plain pixel data');
        },
        (width: number, height: number) =>
          ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData
      );
      // Read the written bytes back with ag-psd: the file, not the constants, is what the editor will open.
      const psd = readPsd(await readFile(filePath), {
        useImageData: true,
        skipCompositeImageData: true,
        skipThumbnail: true,
      });
      expect([psd.width, psd.height]).toEqual([DOCUMENT_SIZE, DOCUMENT_SIZE]);
      expect((psd.children ?? []).map((layer) => layer.name)).toEqual([photo.leftLayerName, photo.rightLayerName]);
      for (const [layerIndex, color] of [photo.left, photo.right].entries()) {
        const layer = psd.children?.[layerIndex];
        const data = layer?.imageData?.data;
        if (!data) throw new Error(`photo ${photo.label}: layer ${layerIndex} has no pixel data`);
        const bad = Array.from({ length: data.length / 4 }, (_, pixel) => pixel).filter(
          (pixel) =>
            data[pixel * 4] !== color.red ||
            data[pixel * 4 + 1] !== color.green ||
            data[pixel * 4 + 2] !== color.blue ||
            data[pixel * 4 + 3] !== 255
        ).length;
        expect(bad, `photo ${photo.label}: layer ${layerIndex} pixels that are not its colour`).toBe(0);
      }
      for (const layer of psd.children ?? []) names.add(layer.name ?? '');
    }
    expect(names.size, 'four distinct layer names across the two photos').toBe(4);
    const a = expectedPixels(PHOTO_A);
    const b = expectedPixels(PHOTO_B);
    const sameRgb = Array.from({ length: a.data.length / 4 }, (_, pixel) => pixel).filter(
      (pixel) =>
        a.data[pixel * 4] === b.data[pixel * 4] &&
        a.data[pixel * 4 + 1] === b.data[pixel * 4 + 1] &&
        a.data[pixel * 4 + 2] === b.data[pixel * 4 + 2]
    ).length;
    expect(sameRgb, 'pixels with the same RGB in both photos').toBe(0);
  });

  test('sequential open: A, its edit and undo change A only, then B replaces A', async ({ page }, testInfo) => {
    const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
    const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
    const expectedA = expectedPixels(PHOTO_A);
    const expectedB = expectedPixels(PHOTO_B);

    await openViaFileMenu(page, pathA, 'none');
    await expectDocument(page, expectedA, 'A freshly opened');
    await expectLayerNames(page, PHOTO_A);
    await expect(getUndoButton(page), 'a freshly opened photo has nothing to undo').toBeDisabled();

    await applyEdit(page, PHOTO_A, expectedA);
    await getUndoButton(page).click();
    // Undo changes the expected document only: A is byte-identical to A freshly opened, and still A's layers.
    await expectDocument(page, expectedA, 'A after undoing its own edit');
    await expectLayerNames(page, PHOTO_A);

    // Whether the undone document still asks to discard is the app's behaviour; either is accepted here, and the
    // test below requires the prompt for a document that is certainly dirty.
    await openViaFileMenu(page, pathB, 'either');
    await expectDocument(page, expectedB, 'B opened over A');
    await expectLayerNames(page, PHOTO_B);
    await expect(getUndoButton(page), "B starts with its own empty history, not A's").toBeDisabled();
  });

  test('B and its own edit, undone, return exactly B', async ({ page }, testInfo) => {
    const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
    const expectedB = expectedPixels(PHOTO_B);

    await openViaFileMenu(page, pathB, 'none');
    await expectDocument(page, expectedB, 'B freshly opened');
    await expectLayerNames(page, PHOTO_B);
    await applyEdit(page, PHOTO_B, expectedB);
    await getUndoButton(page).click();
    await expectDocument(page, expectedB, 'B after undoing its own edit');
    await expectLayerNames(page, PHOTO_B);
  });

  test('an edited B is replaced by A: the discard prompt is required, and nothing of B or its history remains', async ({
    page,
  }, testInfo) => {
    const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
    const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
    const expectedA = expectedPixels(PHOTO_A);
    const expectedB = expectedPixels(PHOTO_B);

    await openViaFileMenu(page, pathB, 'none');
    await expectDocument(page, expectedB, 'B freshly opened');
    await applyEdit(page, PHOTO_B, expectedB);

    // B has an uncommitted-to-disk edit, so the app must ask before replacing it.
    await openViaFileMenu(page, pathA, 'required');
    await expectDocument(page, expectedA, 'A opened over an edited B');
    await expectLayerNames(page, PHOTO_A);
    await expect(getUndoButton(page), "A does not inherit B's edit as undoable history").toBeDisabled();

    // A's own edit applies to A, and undoing it returns exactly A, never B.
    await applyEdit(page, PHOTO_A, expectedA);
    await getUndoButton(page).click();
    await expectDocument(page, expectedA, 'A after undoing its own edit');
    await expectLayerNames(page, PHOTO_A);
  });
});
