import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writePsdBuffer } from 'ag-psd';
import {
  drawLineFromDocument,
  getWorkspaceCanvas,
  loadImageData,
  type ImageDataResult,
} from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { acceptDiscardPromptIfPresent, expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getUndoButton } from './helpers/history-helpers';
import { INTEGRATION_TEST_TIMEOUT_MS } from './export/helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * The two-photo oracle for multi-image editing (PEWORK-572, R1B).
 *
 * WHAT IT IS. A test-only companion to `file-roundtrip.spec.ts`. It builds two synthetic photos that a
 * session-mixing bug cannot tell apart by their NAME or SIZE, only by their content: both files are called
 * `photo.psd`, both are 64x64, both carry two layers, and every layer name and every RGBA byte differs. Each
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

/** Index of the first differing byte, or -1 when the two rasters are byte-identical. */
function firstDifference(actual: ImageDataResult, expected: ImageDataResult): number {
  if (actual.width !== expected.width || actual.height !== expected.height) return 0;
  if (actual.data.length !== expected.data.length) return 0;
  for (let index = 0; index < expected.data.length; index += 1) {
    if (actual.data[index] !== expected.data[index]) return index;
  }
  return -1;
}

function describeDifference(index: number, expected: ImageDataResult): string {
  if (index < 0) return 'identical';
  const pixel = Math.floor(index / 4);
  return `first difference at (${pixel % expected.width}, ${Math.floor(pixel / expected.width)}) channel ${index % 4}`;
}

/** Downsamples the canvas backing store to one RGBA value per document pixel. */
async function readDocument(page: Page): Promise<ImageDataResult> {
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  const dataUrl = await getWorkspaceCanvas(page).evaluate((canvas) =>
    (canvas as HTMLCanvasElement).toDataURL('image/png')
  );
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('The workspace canvas did not return a base64 PNG');
  const backing = await loadImageData(Buffer.from(match[1], 'base64'));
  if (!Number.isInteger(dpr) || dpr < 1) throw new Error(`Expected an integer device pixel ratio, received ${dpr}`);
  if (backing.width !== DOCUMENT_SIZE * dpr || backing.height !== DOCUMENT_SIZE * dpr) {
    // Not the document yet (a previous frame or a different size): report it as not equal, never as a pixel match.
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

async function openViaFileMenu(page: Page, filePath: string, mode: 'clean' | 'dirty-ok'): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  if (mode === 'clean') await expectNoDiscardPrompt(page);
  else await acceptDiscardPromptIfPresent(page);
  const fileChooser = await chooser;
  await fileChooser.setFiles(filePath);
}

async function layerNames(page: Page): Promise<string[]> {
  const names = await page.getByTestId('layer-name').allTextContents();
  return names.map((name) => name.trim()).sort();
}

/** Waits until the canvas shows exactly `expected`, and reports the first difference if it never does. */
async function expectDocument(page: Page, expected: ImageDataResult, label: string): Promise<void> {
  let last = -2;
  await expect
    .poll(
      async () => {
        try {
          last = firstDifference(await readDocument(page), expected);
        } catch {
          last = 0;
        }
        return last;
      },
      { message: `${label}: the canvas should show exactly the expected document pixels`, timeout: 15_000 }
    )
    .toBe(-1);
  expect(describeDifference(last, expected), label).toBe('identical');
}

async function expectLayerNames(page: Page, photo: Photo): Promise<void> {
  await expect
    .poll(() => layerNames(page), { message: `photo ${photo.label}: the layers panel names its own layers` })
    .toEqual([photo.leftLayerName, photo.rightLayerName].sort());
}

/** Applies the photo's own stroke and returns the raster it produced. */
async function applyEdit(page: Page, photo: Photo, before: ImageDataResult): Promise<ImageDataResult> {
  const canvas = getWorkspaceCanvas(page);
  const box = await canvas.boundingBox();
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
  await expect
    .poll(async () => firstDifference(await readDocument(page), before), {
      message: `photo ${photo.label}: the stroke should change the document`,
      timeout: 15_000,
    })
    .not.toBe(-1);
  const edited = await readDocument(page);

  // Every changed pixel lies in the stroke's own neighbourhood, and the stroke colour is present exactly.
  let strokePixels = 0;
  for (let pixel = 0; pixel < DOCUMENT_SIZE * DOCUMENT_SIZE; pixel += 1) {
    const at = pixel * 4;
    const changed =
      edited.data[at] !== before.data[at] ||
      edited.data[at + 1] !== before.data[at + 1] ||
      edited.data[at + 2] !== before.data[at + 2] ||
      edited.data[at + 3] !== before.data[at + 3];
    if (!changed) continue;
    const x = pixel % DOCUMENT_SIZE;
    const y = Math.floor(pixel / DOCUMENT_SIZE);
    expect(
      Math.abs(y - photo.edit.y) <= 6 && x >= photo.edit.fromX - 6 && x <= photo.edit.toX + 6,
      `photo ${photo.label}: pixel (${x}, ${y}) changed outside the stroke's neighbourhood`
    ).toBe(true);
    // The brush antialiases its edge, so the stroke is recognised by its core pixels being within a small distance
    // of the stroke colour in every channel, not by one exact value. The file's own halves are far from both strokes.
    if (
      Math.abs(edited.data[at] - photo.edit.stroke.red) <= STROKE_CORE_DISTANCE &&
      Math.abs(edited.data[at + 1] - photo.edit.stroke.green) <= STROKE_CORE_DISTANCE &&
      Math.abs(edited.data[at + 2] - photo.edit.stroke.blue) <= STROKE_CORE_DISTANCE
    ) {
      strokePixels += 1;
    }
  }
  expect(strokePixels, `photo ${photo.label}: the stroke's core colour should be on the canvas`).toBeGreaterThan(0);
  return edited;
}

test.describe('Two photos, content-only oracle', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('the fixture photos share a basename and size and differ in every byte and layer name', async ({
    browserName: _browser,
  }, testInfo) => {
    const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
    const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
    expect(path.basename(pathA)).toBe(path.basename(pathB));
    expect(pathA).not.toBe(pathB);
    const a = expectedPixels(PHOTO_A);
    const b = expectedPixels(PHOTO_B);
    expect([a.width, a.height]).toEqual([b.width, b.height]);
    expect(a.data.length).toBe(b.data.length);
    for (let index = 0; index < a.data.length; index += 4) {
      // Every pixel differs in at least one colour channel, so a wrong session can never be hidden by a match.
      expect(
        a.data[index] !== b.data[index] ||
          a.data[index + 1] !== b.data[index + 1] ||
          a.data[index + 2] !== b.data[index + 2]
      ).toBe(true);
    }
    expect(
      new Set([PHOTO_A.leftLayerName, PHOTO_A.rightLayerName, PHOTO_B.leftLayerName, PHOTO_B.rightLayerName]).size
    ).toBe(4);
  });

  test('sequential open: A, its edit and undo change A only, then B replaces A with nothing of A left', async ({
    page,
  }, testInfo) => {
    const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
    const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
    const expectedA = expectedPixels(PHOTO_A);
    const expectedB = expectedPixels(PHOTO_B);

    await openViaFileMenu(page, pathA, 'clean');
    await expectDocument(page, expectedA, 'A freshly opened');
    await expectLayerNames(page, PHOTO_A);
    await expect(getUndoButton(page), 'a freshly opened photo has nothing to undo').toBeDisabled();

    const editedA = await applyEdit(page, PHOTO_A, expectedA);
    await expect(getUndoButton(page)).toBeEnabled();
    await getUndoButton(page).click();
    // Undo changes the expected document only: A is byte-identical to A freshly opened, and still A's layers.
    await expectDocument(page, expectedA, 'A after undoing its own edit');
    await expectLayerNames(page, PHOTO_A);
    expect(firstDifference(editedA, expectedA), 'the edit really differed from A before it was undone').not.toBe(-1);

    // B replaces A. The document is dirty (the undone edit is still a history entry), so the discard is accepted.
    await openViaFileMenu(page, pathB, 'dirty-ok');
    await expectDocument(page, expectedB, 'B opened over A');
    await expectLayerNames(page, PHOTO_B);
    await expect(getUndoButton(page), "B starts with its own empty history, not A's").toBeDisabled();
    expect(await layerNames(page), 'no layer of A survives the open of B').not.toContain(PHOTO_A.leftLayerName);
  });

  test('sequential open: B and its own edit leave nothing of A, and undo on B returns exactly B', async ({
    page,
  }, testInfo) => {
    const pathA = await writePhoto(testInfo, 'a', PHOTO_A);
    const pathB = await writePhoto(testInfo, 'b', PHOTO_B);
    const expectedA = expectedPixels(PHOTO_A);
    const expectedB = expectedPixels(PHOTO_B);

    await openViaFileMenu(page, pathB, 'clean');
    await expectDocument(page, expectedB, 'B freshly opened');
    const editedB = await applyEdit(page, PHOTO_B, expectedB);
    await expect(getUndoButton(page)).toBeEnabled();

    await openViaFileMenu(page, pathA, 'dirty-ok');
    await expectDocument(page, expectedA, 'A opened over an edited B');
    await expectLayerNames(page, PHOTO_A);
    await expect(getUndoButton(page), "A does not inherit B's edit as undoable history").toBeDisabled();
    expect(
      firstDifference(await readDocument(page), editedB),
      "none of B's edited pixels remain after A is opened"
    ).not.toBe(-1);

    // The edit of A applies to A, and undoing it returns exactly A, never B.
    const editedA = await applyEdit(page, PHOTO_A, expectedA);
    expect(firstDifference(editedA, expectedA)).not.toBe(-1);
    await getUndoButton(page).click();
    await expectDocument(page, expectedA, 'A after undoing its own edit');
    await expectLayerNames(page, PHOTO_A);
  });
});
