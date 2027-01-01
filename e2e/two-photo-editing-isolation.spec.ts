/**
 * PEWORK-584: editing two photos by the real pointer, keyboard, menus and downloads, judged by exact pixels.
 *
 * The photos share a file name and size and differ in every quadrant, so a photo found by either one, or an edit on the
 * wrong photo, shows. Second-photo opening is off in the product: the memory admission is supplied here, everything else
 * is the app. Defects still open on this source are pinned as expected failures in
 * `src/contexts/__tests__/two-photo-shared-state.open-defect.test.tsx`, because the e2e report gate rejects `test.fail`.
 */
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Download } from '@playwright/test';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import {
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
  type ExportFormat,
} from './export/helpers';
import { documentToCanvasOffset, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton, oldestOf } from './helpers/history-helpers';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

// This route supplies B's incoming charge only. Production A+B accounting
// and decoder qualification belong to the real-admission journeys.
const ADMISSION = `
import { admitPngOpen } from '/src/engine/memory/open-admission.ts';
import { getWorkspaceLedger, openRefusalMessage } from '/src/contexts/open-admission-gate.ts';
import { PNG_HEADER_BYTES } from '/src/engine/memory/png-open-preflight.ts';
export const hasSecondPhotoOpenAdmission = () => getWorkspaceLedger() !== null;
export const isSecondPhotoOpenFeatureEnabled = () => true;
// This spec drives Add Photo only; File > New beside a photo has its own journeys in two-photo-real-journeys.
export function reserveBlankPhoto() {
  return { ok: false, reason: 'unqualified', message: 'This stand-in admits no new blank image.' };
}
export const newPhotoSubmitRefusal = () => 'This stand-in admits no new blank image.';

export async function reserveSecondPhotoOpen(file, outgoingPhoto) {
  await globalThis.heldAdd;
  const ledger = getWorkspaceLedger();
  if (!ledger || !outgoingPhoto) {
    return { ok: false, reason: 'unqualified', message: 'The test requires a ledger and an outgoing photo.' };
  }
  const header = new Uint8Array(await file.slice(0, PNG_HEADER_BYTES).arrayBuffer());
  const result = admitPngOpen(header, ledger, { peakExtraBytes: 0 });
  if (!result.ok) return { ...result, message: openRefusalMessage(result, file.name) };

  let state = 'open';
  return {
    ...result,
    isCurrent: () => getWorkspaceLedger() === ledger,
    outgoing: {
      bytes: { photo: 0, workspace: 0 },
      commit(secondDocumentId) {
        if (state !== 'open' || result.pending.state !== 'materialized' ||
            secondDocumentId === outgoingPhoto.documentId) return false;
        state = 'committed';
        return true;
      },
      drain: () => ({ ok: true }),
      rollback() {
        if (state !== 'open' || result.pending.state === 'pending' ||
            result.pending.state === 'cancelled') return false;
        state = 'rolled-back';
        return true;
      },
    },
  };
}
`;
const SIZE = { width: 64, height: 48 } as const;
const LEDGER_BYTES = 64 * 1024 * 1024;
const PNG_EXPORT: ExportFormat = { label: 'PNG', extension: '.png', verification: 'browser-pixels' };

type Rgb = readonly [number, number, number];
type Photo = readonly [topLeft: Rgb, topRight: Rgb, bottomLeft: Rgb, bottomRight: Rgb];
const A: Photo = [
  [23, 167, 71],
  [179, 61, 137],
  [90, 90, 200],
  [240, 220, 30],
];
const B: Photo = [
  [211, 99, 5],
  [8, 142, 230],
  [60, 20, 20],
  [150, 250, 190],
];

/** The quadrants meet off centre, so a flipped, turned or shifted photo differs from the original. */
function photoPixels(photo: Photo): number[] {
  return Array.from({ length: SIZE.width * SIZE.height }, (_, index) => {
    const x = index % SIZE.width;
    const y = Math.floor(index / SIZE.width);
    return [...photo[(x < 24 ? 0 : 1) + (y < 16 ? 0 : 2)], 255];
  }).flat();
}
const PIXELS_A = photoPixels(A);
const PIXELS_B = photoPixels(B);
const inverse = (pixels: readonly number[]) => pixels.map((value, index) => (index % 4 === 3 ? value : 255 - value));
/** Each row read from the right. */
const mirrored = (pixels: readonly number[]) =>
  pixels.map((_, index) => {
    const pixel = Math.floor(index / 4);
    const x = pixel % SIZE.width;
    return pixels[(pixel - x + SIZE.width - 1 - x) * 4 + (index % 4)]!;
  });

async function writePhoto(testInfo: TestInfo, folder: string, pixels: readonly number[]): Promise<string> {
  const filePath = testInfo.outputPath(folder, 'photo.png');
  await mkdir(path.dirname(filePath), { recursive: true });
  await sharp(Buffer.from(pixels), { raw: { ...SIZE, channels: 4 } })
    .png()
    .toFile(filePath);
  return filePath;
}

/** Compares in the page: `identical`, or the first difference. Another size is a difference, never a match. */
async function expectCanvas(page: Page, expected: readonly number[], message: string): Promise<void> {
  await expect
    .poll(
      () =>
        getWorkspaceCanvas(page).evaluate(
          (element, { want, width, height }) => {
            const canvas = element as HTMLCanvasElement;
            if (canvas.width !== width || canvas.height !== height) return `canvas is ${canvas.width}x${canvas.height}`;
            const { data } = canvas.getContext('2d')!.getImageData(0, 0, width, height);
            const at = want.findIndex((value, index) => value !== data[index]);
            if (at < 0) return 'identical';
            const pixel = Math.floor(at / 4);
            return `(${pixel % width}, ${Math.floor(pixel / width)}) is ${data.slice(pixel * 4, pixel * 4 + 4).join()}, expected ${want.slice(pixel * 4, pixel * 4 + 4).join()}`;
          },
          { want: [...expected], ...SIZE }
        ),
      { message }
    )
    .toBe('identical');
}

/** The canvas once it differs from `before` and two consecutive frames show the same pixels. */
async function changedCanvas(page: Page, before: readonly number[], message: string): Promise<number[]> {
  let pixels: number[] | null = null;
  await expect
    .poll(
      async () => {
        pixels = await getWorkspaceCanvas(page).evaluate(
          async (element, { was, width, height }) => {
            const canvas = element as HTMLCanvasElement;
            const read = () => Array.from(canvas.getContext('2d')!.getImageData(0, 0, width, height).data);
            if (canvas.width !== width || canvas.height !== height) return null;
            const first = read();
            await new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            });
            const second = read();
            const settled = first.every((value, index) => value === second[index]);
            return settled && second.some((value, index) => value !== was[index]) ? second : null;
          },
          { was: [...before], ...SIZE }
        );
        return pixels !== null;
      },
      { message }
    )
    .toBe(true);
  return pixels!;
}

const tab = (page: Page, index: number) => page.getByRole('tab').nth(index);

async function chooseFile(page: Page, item: string, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId(item).click();
  await (await chooser).setFiles(filePath);
}

/** Drops a PNG on the workspace, the route that still replaces the photo on screen. */
async function dropFile(page: Page, filePath: string): Promise<void> {
  const file = { bytes: Array.from(await readFile(filePath)), name: path.basename(filePath) };
  const dataTransfer = await page.evaluateHandle(({ bytes, name }) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/png' }));
    return transfer;
  }, file);
  await getWorkspaceCanvas(page).dispatchEvent('drop', { dataTransfer });
}

async function openA(page: Page, testInfo: TestInfo): Promise<void> {
  await chooseFile(page, 'header-file-open-button', await writePhoto(testInfo, 'a', PIXELS_A));
  await expectCanvas(page, PIXELS_A, 'A opens as its file');
  await expect(getUndoButton(page)).toBeDisabled();
}

async function addB(page: Page, testInfo: TestInfo): Promise<void> {
  await chooseFile(page, 'header-file-add-photo-button', await writePhoto(testInfo, 'b', PIXELS_B));
  await expect(page.getByRole('tab')).toHaveCount(2);
  await expect(tab(page, 1)).toHaveAttribute('aria-selected', 'true');
  await expectCanvas(page, PIXELS_B, 'B opens as its file');
}

async function show(page: Page, index: number, pixels: readonly number[], message: string): Promise<void> {
  await tab(page, index).click();
  await expect(tab(page, index)).toHaveAttribute('aria-selected', 'true');
  await expectCanvas(page, pixels, message);
}

async function drag(page: Page, from: readonly [number, number], to: readonly [number, number]): Promise<void> {
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  const at = ([x, y]: readonly [number, number]) => {
    const offset = documentToCanvasOffset(box, x, y, SIZE);
    return [box.x + offset.x, box.y + offset.y] as const;
  };
  await page.mouse.move(...at(from));
  await page.mouse.down();
  await page.mouse.move(...at(to), { steps: 8 });
  await page.mouse.up();
}

async function stroke(page: Page, hex: string, y: number, before: readonly number[]): Promise<number[]> {
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, hex, true);
  await drag(page, [10, y], [50, y]);
  await expect(getUndoButton(page)).toBeEnabled();
  await getUndoButton(page).click();
  await expectCanvas(page, before, 'Undo takes the stroke away');
  await getRedoButton(page).click();
  return changedCanvas(page, before, 'Redo brings the stroke back');
}

/** The measuring tools share the Eyedropper's place in the toolbar. */
async function measureWith(page: Page, toolName: string, label: string): Promise<void> {
  await openToolFlyout(page, 'eyedropper');
  await selectFromFlyout(page, { toolName, label });
}

/** Where the photo is drawn, from the centre of the canvas area, in CSS pixels, and the zoom the Hand tool shows. */
async function shownView(page: Page) {
  const root = (await page.getByTestId('canvas-gesture-root').boundingBox())!;
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  const scale = Math.min(box.width / SIZE.width, box.height / SIZE.height);
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    x: round(box.x + box.width / 2 - root.x - root.width / 2),
    y: round(box.y + box.height / 2 - root.y - root.height / 2),
    width: round(SIZE.width * scale),
    height: round(SIZE.height * scale),
    zoom: await page.getByTestId('hand-zoom-level').textContent(),
  };
}

async function pan(page: Page, x: number, y: number): Promise<void> {
  const root = (await page.getByTestId('canvas-gesture-root').boundingBox())!;
  const from = [root.x + root.width / 2, root.y + root.height / 2] as const;
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(from[0] + x, from[1] + y, { steps: 4 });
  await page.mouse.up();
}

test.describe('editing two photos', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });
  test.beforeEach(async ({ page }) => {
    await page.route('**/src/contexts/second-photo-open-admission.ts*', (route) =>
      route.fulfill({ status: 200, contentType: 'text/javascript', body: ADMISSION })
    );
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await page.evaluate(async (bytes) => {
      const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
      const { setExportMemoryPolicy } = await load('/src/contexts/export-memory-gate.ts');
      const { WorkspaceMemoryLedger } = await load('/src/engine/memory/architecture-workspace-memory-ledger.ts');
      const ledger = new WorkspaceMemoryLedger(bytes);
      setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    }, LEDGER_BYTES);
  });

  test('edits, Undo and Redo stay with their own photo through repeated switches', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    const a1 = await stroke(page, '#ff0000', 8, PIXELS_A);
    await addB(page, testInfo);
    await expect(getUndoButton(page)).toBeDisabled();
    const b1 = await stroke(page, '#00ffff', 30, PIXELS_B);
    await show(page, 0, a1, 'A keeps its stroke');
    const a2 = await stroke(page, '#0000ff', 40, a1);
    await show(page, 1, b1, 'B keeps its stroke');
    await getUndoButton(page).click();
    await expectCanvas(page, PIXELS_B, 'undo B');
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 0, a2, 'A unaffected by undo in B');
    await getUndoButton(page).click();
    await expectCanvas(page, a1, 'A undo one');
    await show(page, 1, PIXELS_B, 'B undone');
    await getRedoButton(page).click();
    await expectCanvas(page, b1, 'B redo');
    await show(page, 0, a1, 'A undone');
    await getRedoButton(page).click();
    await expectCanvas(page, a2, 'A redo');
    await getUndoButton(page).click();
    await expectCanvas(page, a1, 'A undo');
    await getUndoButton(page).click();
    await expectCanvas(page, PIXELS_A, 'A undo to file');
  });

  test('each photo keeps its own selection', async ({ page }, testInfo) => {
    // Read by what an inversion changes: the ants are thinner than a pixel on a photo this small.
    const invertAndUndo = async (before: readonly number[], message: string) => {
      await page.keyboard.press('ControlOrMeta+i');
      const inverted = await changedCanvas(page, before, message);
      await getUndoButton(page).click();
      await expectCanvas(page, before, `${message}, undone`);
      return inverted;
    };
    await openA(page, testInfo);
    await clickToolButton(page, 'rectangular-selection');
    await drag(page, [5, 5], [20, 20]);
    await expect(getUndoButton(page)).toBeEnabled();
    const insideA = await invertAndUndo(PIXELS_A, 'A inverted inside its selection');
    expect(insideA).not.toEqual(inverse(PIXELS_A));

    await addB(page, testInfo);
    expect(await invertAndUndo(PIXELS_B, 'B has no selection')).toEqual(inverse(PIXELS_B));
    await clickToolButton(page, 'rectangular-selection');
    await drag(page, [30, 20], [60, 40]);
    await expect(getUndoButton(page)).toBeEnabled();
    const insideB = await invertAndUndo(PIXELS_B, 'B inverted inside its selection');
    expect(insideB).not.toEqual(inverse(PIXELS_B));

    await show(page, 0, PIXELS_A, 'A');
    expect(await invertAndUndo(PIXELS_A, 'A still has its selection')).toEqual(insideA);
    await show(page, 1, PIXELS_B, 'B');
    expect(await invertAndUndo(PIXELS_B, 'B still has its selection')).toEqual(insideB);
  });

  test('pixels copied in one open photo paste into the other as a layer of that photo only', async ({
    page,
  }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await show(page, 0, PIXELS_A, 'A');
    await clickToolButton(page, 'rectangular-selection');
    await drag(page, [5, 5], [20, 13]);
    await expect(getUndoButton(page)).toBeEnabled();
    await page.keyboard.press('ControlOrMeta+c');
    await show(page, 1, PIXELS_B, 'B');
    await page.keyboard.press('ControlOrMeta+v');
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    await show(page, 0, PIXELS_A, 'A');
    await expect(page.getByTestId('layer-row')).toHaveCount(1);
  });

  test('a stroke in progress holds the switch and lands on the photo it was drawn on', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await show(page, 0, PIXELS_A, 'A');
    await clickToolButton(page, 'draw');
    await tab(page, 1).focus();
    const box = (await getWorkspaceCanvas(page).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 4 });
    await tab(page, 1).evaluate((el) => (el as HTMLElement).click());
    await expect(page.getByRole('alert')).toContainText('Finish the current edit');
    await page.mouse.up();
    const a1 = await changedCanvas(page, PIXELS_A, 'stroke on A');
    await show(page, 1, PIXELS_B, 'B');
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 0, a1, 'A');
  });

  test('Save writes the visible photo under its own name', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    const a1 = await stroke(page, '#ff0000', 8, PIXELS_A);
    await addB(page, testInfo);
    const b1 = await stroke(page, '#00ffff', 30, PIXELS_B);
    for (const [index, name, pixels] of [
      [0, 'save-a', a1],
      [1, 'save-b', b1],
    ] as const) {
      await show(page, index, pixels, name);
      await openSaveDialog(page);
      await fillSaveDialog(page, name, PNG_EXPORT.label);
      const download = await submitSaveDialogForDownload(page, PNG_EXPORT);
      const saved = testInfo.outputPath(`${name}.png`);
      await download.saveAs(saved);
      const raw = await sharp(await readFile(saved))
        .ensureAlpha()
        .raw()
        .toBuffer();
      expect(raw.equals(Buffer.from(pixels))).toBe(true);
      await expect(page.getByTestId('save-dialog')).toHaveCount(0);
    }
  });

  test('an inversion is finished on its own photo when the other is shown at once', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await show(page, 0, PIXELS_A, 'A');
    await page.keyboard.press('ControlOrMeta+i');
    await show(page, 1, PIXELS_B, 'B is not inverted');
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 0, inverse(PIXELS_A), 'A is inverted');
    await expect(getUndoButton(page)).toBeEnabled();
  });

  test('a crop box drawn on one photo never crops the other', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await show(page, 0, PIXELS_A, 'A');
    await clickToolButton(page, 'crop');
    await drag(page, [10, 10], [40, 30]);
    await show(page, 1, PIXELS_B, 'B is whole');
    await page.keyboard.press('Enter');
    await expectCanvas(page, PIXELS_B, 'Enter on B applies nothing of A');
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 0, PIXELS_A, 'A is whole');
  });

  test('text being typed holds the switch', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await show(page, 0, PIXELS_A, 'A');
    await clickToolButton(page, 'text');
    await drag(page, [5, 5], [40, 30]);
    await page.keyboard.type('Hi');
    await tab(page, 1).click();
    await expect(page.getByRole('alert')).toContainText('Finish the current edit');
    await expect(tab(page, 0)).toHaveAttribute('aria-selected', 'true');
  });

  test('closing one edited photo leaves the other edited, undoable and guarded', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    const a1 = await stroke(page, '#ff0000', 8, PIXELS_A);
    await addB(page, testInfo);
    await stroke(page, '#00ffff', 30, PIXELS_B);
    await tab(page, 1).hover(); // The close button takes the pointer only while its photo is hovered.
    await page.getByRole('button', { name: 'Close photo.png (2) and discard unsaved changes' }).click();
    await expectCanvas(page, a1, 'A keeps its stroke');
    await getUndoButton(page).click();
    await expectCanvas(page, PIXELS_A, 'A undoes its stroke');
    await getRedoButton(page).click();
    await expectCanvas(page, a1, 'A redoes its stroke');
    const [dialog] = await Promise.all([
      page.waitForEvent('dialog').then(async (shown) => {
        await shown.accept();
        return shown;
      }),
      page.reload(),
    ]);
    expect(dialog.type()).toBe('beforeunload');
  });

  test('leaving the page is guarded while only the hidden photo has changes', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await stroke(page, '#ff0000', 8, PIXELS_A);
    await addB(page, testInfo);
    const [dialog] = await Promise.all([
      page.waitForEvent('dialog').then(async (shown) => {
        await shown.accept();
        return shown;
      }),
      page.reload(),
    ]);
    expect(dialog.type()).toBe('beforeunload');
  });

  test('the photo row answers Left and Right itself and leaves Enter and Space to its buttons', async ({
    page,
  }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await tab(page, 1).focus();
    await page.keyboard.press('ArrowLeft');
    await expect(tab(page, 0)).toBeFocused();
    await expect(tab(page, 1), 'moving focus switches nothing').toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(tab(page, 0)).toHaveAttribute('aria-selected', 'true');
    await expectCanvas(page, PIXELS_A, 'Enter shows A');
    await page.keyboard.press('ArrowRight');
    await expect(tab(page, 1)).toBeFocused();
    await page.keyboard.press('Space');
    await expect(tab(page, 1)).toHaveAttribute('aria-selected', 'true');
    await expectCanvas(page, PIXELS_B, 'Space shows B');
    await expect(getUndoButton(page), 'no key edited the photo').toBeDisabled();
  });

  test('each photo keeps its own zoom and position', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await clickToolButton(page, 'hand');
    const areaAlone = (await page.getByTestId('canvas-gesture-root').boundingBox())!;
    await page.getByTestId('hand-zoom-in').click();
    await page.getByTestId('hand-zoom-in').click();
    await pan(page, 60, -35);
    const viewA = await shownView(page);
    expect(viewA).toMatchObject({ x: 60, y: -35 });

    await addB(page, testInfo);
    await clickToolButton(page, 'hand');
    const area = (await page.getByTestId('canvas-gesture-root').boundingBox())!;
    expect(area.height, 'the row of photos takes room from the canvas').toBeLessThan(areaAlone.height);
    const fitted = Math.min(area.width / SIZE.width, area.height / SIZE.height) * SIZE.width;
    const fresh = await shownView(page);
    expect(fresh).toMatchObject({ x: 0, y: 0 });
    expect(Math.abs(fresh.width - fitted), 'B opens fitted to the screen').toBeLessThan(3);

    await page.getByTestId('hand-zoom-out').click();
    await pan(page, -45, 20);
    const viewB = await shownView(page);
    expect(viewB).toMatchObject({ x: -45, y: 20 });

    for (const [index, pixels, view, name] of [
      [0, PIXELS_A, viewA, 'A'],
      [1, PIXELS_B, viewB, 'B'],
      [0, PIXELS_A, viewA, 'A again'],
    ] as const) {
      await show(page, index, pixels, name);
      await expect.poll(() => shownView(page), { message: `the view of ${name}` }).toEqual(view);
    }
  });

  test('the ruler line and the colour samplers come back with their photo', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await measureWith(page, 'color-sampler', 'Color Sampler Tool');
    await drag(page, [10, 8], [10, 8]);
    const sampler = page.getByTestId('color-sampler-1');
    await expect(sampler).toHaveText(A[0].join(', '));
    await measureWith(page, 'ruler', 'Ruler Tool');
    await drag(page, [10, 10], [40, 30]);
    const length = page.getByTestId('ruler-d1');
    await expect(length).not.toHaveText('');
    const lineOfA = (await length.textContent())!;

    await addB(page, testInfo);
    await measureWith(page, 'ruler', 'Ruler Tool');
    await expect(length).toHaveText('');
    await drag(page, [5, 5], [15, 5]);
    await expect(length).not.toHaveText('');
    const lineOfB = (await length.textContent())!;
    expect(lineOfB).not.toBe(lineOfA);
    await measureWith(page, 'color-sampler', 'Color Sampler Tool');
    await expect(sampler).toHaveCount(0);

    await show(page, 0, PIXELS_A, 'A');
    await expect(sampler).toHaveText(A[0].join(', '));
    await measureWith(page, 'ruler', 'Ruler Tool');
    await expect(length).toHaveText(lineOfA);
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 1, PIXELS_B, 'B');
    await expect(length).toHaveText(lineOfB);
  });

  test('pixels copied in A paste into B, which was added after the copy', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await clickToolButton(page, 'rectangular-selection');
    await drag(page, [5, 5], [20, 13]);
    await expect(getUndoButton(page)).toBeEnabled();
    await page.keyboard.press('ControlOrMeta+c');
    await addB(page, testInfo);
    await page.keyboard.press('ControlOrMeta+v');
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    const pasted = await changedCanvas(page, PIXELS_B, 'the paste shows on B');
    const changed = new Set<string>();
    for (let at = 0; at < pasted.length; at += 4) {
      const pixel = pasted.slice(at, at + 4).join();
      if (pixel !== PIXELS_B.slice(at, at + 4).join()) changed.add(pixel);
    }
    expect([...changed], 'only the copied colour of A was added').toEqual([[...A[0], 255].join()]);

    await show(page, 0, PIXELS_A, 'A has no paste');
    await expect(page.getByTestId('layer-row')).toHaveCount(1);
    await show(page, 1, pasted, 'B keeps the paste');
    await getUndoButton(page).click();
    await expectCanvas(page, PIXELS_B, 'one Undo takes the paste away');
    await expect(getUndoButton(page)).toBeDisabled();
  });

  test('an empty Filter Gallery lets the switch through and one with a filter holds it', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-filter-gallery-button').click();
    await expect(page.getByTestId('filter-gallery-empty')).toBeVisible();
    await show(page, 0, PIXELS_A, 'A');
    await expect(page.getByRole('alert')).toHaveCount(0);

    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(1);
    await tab(page, 1).click();
    await expect(page.getByRole('alert')).toContainText('Finish the current edit');
    await expect(tab(page, 0)).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('filter-gallery-cancel').click();
    await show(page, 1, PIXELS_B, 'B');
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 0, PIXELS_A, 'nothing was applied to A');
    await expect(getUndoButton(page)).toBeDisabled();
  });

  /** Photo B is chosen but stays loading until the returned function is called. */
  async function addBHeld(page: Page, testInfo: TestInfo): Promise<() => Promise<void>> {
    await page.evaluate(() => {
      const held = globalThis as unknown as { heldAdd: Promise<void>; releaseAdd: () => void };
      held.heldAdd = new Promise((resolve) => {
        held.releaseAdd = resolve;
      });
    });
    await chooseFile(page, 'header-file-add-photo-button', await writePhoto(testInfo, 'b', PIXELS_B));
    return async () => {
      await page.evaluate(() => (globalThis as unknown as { releaseAdd: () => void }).releaseAdd());
      await expect(page.getByRole('tab')).toHaveCount(2);
      await expectCanvas(page, PIXELS_B, 'B is shown');
    };
  }

  test('a pinch held while the second photo opens moves only the first', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await clickToolButton(page, 'hand');
    const release = await addBHeld(page, testInfo);
    const root = (await page.getByTestId('canvas-gesture-root').boundingBox())!;
    const [x, y] = [root.x + root.width / 2, root.y + root.height / 2];
    const touch = await page.context().newCDPSession(page);
    const fingers = (type: 'touchStart' | 'touchMove' | 'touchEnd', apart: number, shift = 0) =>
      touch.send('Input.dispatchTouchEvent', {
        type,
        touchPoints:
          type === 'touchEnd'
            ? []
            : [
                { id: 1, x: x - apart + shift, y },
                { id: 2, x: x + apart + shift, y },
              ],
      });
    await fingers('touchStart', 40);
    await fingers('touchMove', 60);
    await fingers('touchMove', 80, 30);
    await expect.poll(async () => (await shownView(page)).x).toBeGreaterThan(20);
    const viewA = await shownView(page);

    await release();
    await clickToolButton(page, 'hand');
    const fresh = await shownView(page);
    expect(fresh).toMatchObject({ x: 0, y: 0 });
    await fingers('touchMove', 100, 60);
    await fingers('touchMove', 120, 90);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        })
    );
    expect(await shownView(page), 'the fingers were put on A').toEqual(fresh);
    await fingers('touchEnd', 0);
    expect(await shownView(page)).toEqual(fresh);

    await fingers('touchStart', 40);
    await fingers('touchMove', 60);
    await fingers('touchMove', 80, 30);
    await expect.poll(async () => (await shownView(page)).x, { message: 'a new pinch moves B' }).toBeGreaterThan(20);
    await fingers('touchEnd', 0);
    await show(page, 0, PIXELS_A, 'A');
    await expect.poll(() => shownView(page), { message: 'A as the pinch left it' }).toEqual(viewA);
  });

  test('a layer dropped in a new place just before a switch keeps that place', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await show(page, 0, PIXELS_A, 'A');
    await page.getByTestId('layers-new-layer-button').click();
    await page.getByTestId('layers-new-layer-button').click();
    const rows = page.getByTestId('layer-row');
    await expect(rows).toHaveCount(3);
    const order = () => rows.evaluateAll((all) => all.map((row) => row.getAttribute('data-layer-id')));
    const [top, middle, bottom] = await order();
    // The second tab is chosen right after the drop, as a finger resting on it would.
    await page.evaluate(() => {
      const chooseB = () => setTimeout(() => (document.querySelectorAll('[role=tab]')[1] as HTMLElement).click());
      document.addEventListener('drop', chooseB, { once: true, capture: true });
    });
    await rows.nth(0).getByTestId('layer-row-content').dragTo(page.getByTestId('layers-bottom-drop-target'));
    await expect(page.getByRole('alert')).toContainText('Finish the current edit');
    await expect.poll(order, { message: 'the drop is kept' }).toEqual([middle, bottom, top]);
    await show(page, 1, PIXELS_B, 'B');
    await expect(rows).toHaveCount(1);
    await show(page, 0, PIXELS_A, 'A');
    expect(await order()).toEqual([middle, bottom, top]);
  });

  test('a polygonal lasso being drawn holds the switch until it is cancelled', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await openToolFlyout(page, 'freehand-lasso');
    await selectFromFlyout(page, { toolName: 'polygonal-lasso', label: 'Polygonal Lasso Tool' });
    await drag(page, [5, 5], [5, 5]);
    await drag(page, [30, 5], [30, 5]);
    await tab(page, 0).click();
    await expect(page.getByRole('alert')).toContainText('Finish the current edit');
    await expect(tab(page, 1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Escape');
    await show(page, 0, PIXELS_A, 'A');
    await page.keyboard.press('Enter');
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 1, PIXELS_B, 'B');
    await expect(getUndoButton(page)).toBeDisabled();
  });

  test('an open filter dialog holds the second photo off and its Cancel leaves both alone', async ({
    page,
  }, testInfo) => {
    await openA(page, testInfo);
    await addBHeld(page, testInfo);
    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-noise-button').click();
    await page.getByTestId('filter-menu-median-button').click();
    await expect(page.getByTestId('filter-dialog')).toBeVisible();
    await page.evaluate(() => (globalThis as unknown as { releaseAdd: () => void }).releaseAdd());
    await expect(page.getByText('Finish the current edit before adding another photo.')).toBeVisible();
    await expect(page.getByTestId('filter-dialog')).toBeVisible();
    await page.getByTestId('filter-dialog-cancel').click();
    await expectCanvas(page, PIXELS_A, 'A');
    await expect(getUndoButton(page)).toBeDisabled();
  });

  // This spec's stand-in admits any number of photos; the real memory count refuses a third (PEWORK-1774).
  test('File > Open adds a tab, asks nothing and leaves both open photos as they were', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    const a1 = await stroke(page, '#ff0000', 8, PIXELS_A);
    await addB(page, testInfo);
    const third = inverse(PIXELS_B);
    await chooseFile(page, 'header-file-open-button', await writePhoto(testInfo, 'c', third));
    await expectCanvas(page, third, 'the opened photo');
    await expect(page.getByRole('tab')).toHaveCount(3);
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 0, a1, 'A');
    await getUndoButton(page).click();
    await expectCanvas(page, PIXELS_A, 'A undone');
    await show(page, 1, PIXELS_B, 'B is still open');
    await show(page, 2, third, 'the opened photo again');
  });

  test('a dropped file replaces only the photo on screen and asks about that one', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    const a1 = await stroke(page, '#ff0000', 8, PIXELS_A);
    await addB(page, testInfo);
    const third = inverse(PIXELS_B);
    // B is untouched, so nothing is asked although the hidden A has changes.
    await dropFile(page, await writePhoto(testInfo, 'c', third));
    await expectCanvas(page, third, 'the opened photo');
    await expect(page.getByRole('tab')).toHaveCount(2);
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 0, a1, 'A');
    await getUndoButton(page).click();
    await expectCanvas(page, PIXELS_A, 'A undone');
    await getRedoButton(page).click();
    await expectCanvas(page, a1, 'A redone');
    await show(page, 1, third, 'the opened photo again');
    await expect(getUndoButton(page)).toBeDisabled();
  });

  test('saving one photo clears only its own mark', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await stroke(page, '#ff0000', 8, PIXELS_A);
    await addB(page, testInfo);
    await stroke(page, '#00ffff', 30, PIXELS_B);
    await openSaveDialog(page);
    await fillSaveDialog(page, 'saved-b', PNG_EXPORT.label);
    await submitSaveDialogForDownload(page, PNG_EXPORT);
    await expect(page.getByTestId('save-dialog')).toHaveCount(0);
    await expect(tab(page, 1)).toContainText('saved-b');
    await expect(tab(page, 1).getByTestId('photo-carousel-dirty')).toHaveCount(0);
    await expect(tab(page, 0).getByTestId('photo-carousel-dirty')).toHaveCount(1);
  });

  test('the History panel and the shortcuts act on the photo just shown', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    const a1 = await stroke(page, '#ff0000', 8, PIXELS_A);
    await addB(page, testInfo);
    const b1 = await stroke(page, '#00ffff', 30, PIXELS_B);
    await tab(page, 0).click();
    await page.keyboard.press('ControlOrMeta+z');
    await expectCanvas(page, PIXELS_A, 'the shortcut undoes A');
    await show(page, 1, b1, 'B keeps its stroke');
    await oldestOf(page.getByTitle('Click to go back to this state')).click();
    await expectCanvas(page, PIXELS_B, 'the first state of B');
    await show(page, 0, PIXELS_A, 'A');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expectCanvas(page, a1, 'the shortcut redoes A');
    await show(page, 1, PIXELS_B, 'B stays rewound');
    await expect(getRedoButton(page)).toBeEnabled();
  });

  test('a layer name being typed keeps its photo on screen until it is entered', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addBHeld(page, testInfo);
    const name = page.getByTestId('layer-name');
    await name.dblclick();
    await page.keyboard.type('Sky');
    await page.evaluate(() => (globalThis as unknown as { releaseAdd: () => void }).releaseAdd());
    await expect(page.getByText('Finish the current edit before adding another photo.')).toBeVisible();
    await expect(name).toBeFocused();
    await page.keyboard.type(' line');
    await page.keyboard.press('Enter');
    await expect(name).toHaveText('Sky line');
    await addB(page, testInfo);
    await expect(name).not.toContainText('Sky');
    await expect(getUndoButton(page)).toBeDisabled();
    await name.dblclick();
    await page.keyboard.type('Sea');
    await show(page, 0, PIXELS_A, 'A');
    await expect(name).toHaveText('Sky line');
    await getUndoButton(page).click();
    await expect(name).not.toContainText('Sky');
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 1, PIXELS_B, 'B');
    await expect(name).toHaveText('Sea');
  });

  test('a Zoom slider held while the other photo is chosen does not zoom that one', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await clickToolButton(page, 'zoom');
    const slider = page.locator('#view-zoom-slider');
    const opened = await slider.inputValue();
    await show(page, 0, PIXELS_A, 'A');
    await clickToolButton(page, 'zoom');
    const box = (await slider.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * 0.5, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.3, y, { steps: 3 });
    await expect(slider).not.toHaveValue(opened);
    // As a second finger would.
    await page.evaluate(() => (document.querySelectorAll('[role=tab]')[1] as HTMLElement).click());
    await expect(tab(page, 1)).toHaveAttribute('aria-selected', 'true');
    await expect(slider).toHaveValue(opened);
    await page.mouse.move(box.x + box.width * 0.9, y, { steps: 4 });
    await page.mouse.up();
    await expect(slider).toHaveValue(opened);
  });

  test('wheel zoom and pan stay with the photo under the pointer', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await clickToolButton(page, 'hand');
    const release = await addBHeld(page, testInfo);
    const root = (await page.getByTestId('canvas-gesture-root').boundingBox())!;
    const wheel = async (x: number, y: number, zoom: boolean) => {
      await page.mouse.move(root.x + root.width / 2, root.y + root.height / 2);
      if (zoom) await page.keyboard.down('Control');
      await page.mouse.wheel(x, y);
      if (zoom) await page.keyboard.up('Control');
    };
    const first = await shownView(page);
    await wheel(0, 120, true);
    await wheel(-40, -30, false);
    await expect.poll(async () => (await shownView(page)).x).toBe(40);
    const viewA = await shownView(page);
    expect(viewA.width).toBeLessThan(first.width);
    await release();
    await clickToolButton(page, 'hand');
    const fresh = await shownView(page);
    expect(fresh).toMatchObject({ x: 0, y: 0 });
    await wheel(15, 0, false);
    await expect.poll(async () => (await shownView(page)).x).toBe(-15);
    await show(page, 0, PIXELS_A, 'A');
    await clickToolButton(page, 'hand');
    await expect.poll(() => shownView(page)).toEqual(viewA);
  });

  for (const [menu, item] of [
    ['noise', 'median'],
    ['blur', 'gaussian-blur'],
  ] as const) {
    test(`${item} applied just before the other photo is chosen lands on its own photo once`, async ({
      page,
    }, testInfo) => {
      await openA(page, testInfo);
      await addB(page, testInfo);
      await show(page, 0, PIXELS_A, 'A');
      await page.getByTestId('header-filter-menu-button').click();
      await page.getByTestId(`filter-menu-${menu}-button`).click();
      await page.getByTestId(`filter-menu-${item}-button`).click();
      await expect(page.getByTestId('filter-dialog-ok')).toBeEnabled();
      await page.evaluate(() => {
        (document.querySelector('[data-testid=filter-dialog-ok]') as HTMLElement).click();
        (document.querySelectorAll('[role=tab]')[1] as HTMLElement).click();
      });
      await expect(page.getByTestId('filter-dialog')).toHaveCount(0);
      await show(page, 1, PIXELS_B, 'B is not filtered');
      await expect(getUndoButton(page)).toBeDisabled();
      await tab(page, 0).click();
      await changedCanvas(page, PIXELS_A, 'A is filtered');
      await getUndoButton(page).click();
      await expectCanvas(page, PIXELS_A, 'one Undo takes it away');
      await expect(getUndoButton(page)).toBeDisabled();
    });
  }

  test('Save keeps A selected until its PNG encoder settles, then B can be chosen', async ({ page }, testInfo) => {
    const settled = () =>
      expect
        .poll(() =>
          page.evaluate(async () => {
            const { pageView } = await import(
              new URL('/src/contexts/open-physical-scope.ts', window.location.origin).href
            );
            const scope = pageView();
            return (
              !scope.holdsPage() &&
              !scope.hasHold() &&
              !scope.topologyHeld() &&
              !scope.heavyHeld() &&
              !scope.hasUnsettledMemory()
            );
          })
        )
        .toBe(true);
    await openA(page, testInfo);
    const a1 = await stroke(page, '#ff0000', 8, PIXELS_A);
    await settled();
    await addB(page, testInfo);
    const b1 = await stroke(page, '#00ffff', 30, PIXELS_B);
    await settled();
    await show(page, 0, a1, 'A');
    await settled();
    const aId = await tab(page, 0).getAttribute('data-photo-id');
    const bId = await tab(page, 1).getAttribute('data-photo-id');
    if (!aId || !bId || aId === bId) throw new Error('Expected two distinct photo sessions');
    const photoTabs = page.getByTestId('photo-carousel-item').getByRole('tab', { includeHidden: true });
    const photoTab = (id: string) => photoTabs.and(page.locator(`[data-photo-id=${JSON.stringify(id)}]`));
    const aTab = photoTab(aId);
    const bTab = photoTab(bId);
    await expect(aTab).toHaveAttribute('title', 'photo.png (1)');
    await expect(bTab).toHaveAttribute('title', 'photo.png (2)');
    await openSaveDialog(page);
    await fillSaveDialog(page, 'held-a', PNG_EXPORT.label);
    const gate = await page.evaluateHandle(() => {
      const prototype = HTMLCanvasElement.prototype;
      const encode = prototype.toBlob;
      let started = 0;
      let encoded = 0;
      let delivered = 0;
      let released = false;
      let pending: (() => void) | undefined;
      const restore = () => {
        if (prototype.toBlob === intercept) prototype.toBlob = encode;
      };
      function intercept(this: HTMLCanvasElement, callback: BlobCallback, type?: string, quality?: number) {
        // The carousel's WebP thumbnail can encode on its own schedule.
        if (type !== 'image/png') return encode.call(this, callback, type, quality);
        restore();
        started += 1;
        encode.call(
          this,
          (blob) => {
            encoded += 1;
            const deliver = () => {
              delivered += 1;
              callback(blob);
            };
            if (released) deliver();
            else pending = deliver;
          },
          type,
          quality
        );
      }
      prototype.toBlob = intercept;
      return {
        counts: () => ({ started, encoded, delivered }),
        release() {
          restore();
          if (released) return;
          released = true;
          const deliver = pending;
          pending = undefined;
          deliver?.();
        },
      };
    });
    const downloads: Download[] = [];
    const onDownload = (download: Download) => downloads.push(download);
    page.on('download', onDownload);
    let primaryFailure: unknown;
    let hasPrimaryFailure = false;
    let cleanupFailure: unknown;
    let hasCleanupFailure = false;
    try {
      const counts = () => gate.evaluate((held) => held.counts());
      await page.getByTestId('save-dialog-submit-button').click();
      await expect.poll(counts).toEqual({ started: 1, encoded: 1, delivered: 0 });
      await expect(page.getByText('Could not switch photos. Finish the current edit and try again.')).toHaveCount(0);
      // The modal covers the tabs. Invoke the tab's actual click handler
      // while the application still awaits the real PNG callback.
      await bTab.evaluate((element) => (element as HTMLElement).click());
      await expect(page.getByRole('alert', { includeHidden: true })).toContainText(
        'Could not switch photos. Finish the current edit'
      );
      await expect(photoTabs).toHaveCount(2);
      await expect(aTab).toHaveAttribute('aria-selected', 'true');
      await expect(bTab).toHaveAttribute('aria-selected', 'false');
      await expectCanvas(page, a1, 'A stays visible until Save settles');
      await expect(bTab.getByTestId('photo-carousel-dirty')).toHaveCount(1);
      await expect(bTab).toHaveAttribute('title', 'photo.png (2)');
      expect(downloads).toHaveLength(0);

      await gate.evaluate((held) => held.release());
      await expect.poll(() => downloads.length).toBe(1);
      expect(await counts()).toEqual({ started: 1, encoded: 1, delivered: 1 });
      const download = downloads[0]!;
      expect(download.suggestedFilename()).toBe('held-a.png');
      const saved = testInfo.outputPath('held-a.png');
      await download.saveAs(saved);
      const { data, info } = await sharp(await readFile(saved))
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(info).toMatchObject({ ...SIZE, channels: 4 });
      expect(data.equals(Buffer.from(a1))).toBe(true);

      await expect(page.getByTestId('save-dialog')).toHaveCount(0);
      await expect(photoTabs).toHaveCount(2);
      await expect(aTab).toHaveAttribute('title', 'held-a');
      await expect(aTab.getByTestId('photo-carousel-dirty')).toHaveCount(0);
      // Saving A removes the duplicate filename. The same B no longer needs an ordinal.
      await expect(bTab).toHaveAttribute('title', 'photo.png');
      await settled();
      await expect(aTab).toHaveAttribute('aria-selected', 'true');
      await expect(bTab).toHaveAttribute('aria-selected', 'false');
      await bTab.click();
      await expect(bTab).toHaveAttribute('aria-selected', 'true');
      await expectCanvas(page, b1, 'a fresh switch shows B with its own stroke');
      await expect(bTab.getByTestId('photo-carousel-dirty')).toHaveCount(1);
      await expect(bTab).toHaveAttribute('title', 'photo.png');
      await settled();
      await getUndoButton(page).click();
      await expectCanvas(page, PIXELS_B, 'Undo on B removes only the B stroke');
      await settled();
      await getRedoButton(page).click();
      await expectCanvas(page, b1, 'Redo restores the B stroke');
      await settled();
      await aTab.click();
      await expect(aTab).toHaveAttribute('aria-selected', 'true');
      await expectCanvas(page, a1, 'A is still the accepted saved photo');
      await expect(aTab.getByTestId('photo-carousel-dirty')).toHaveCount(0);
      expect(downloads).toHaveLength(1);
    } catch (error) {
      primaryFailure = error;
      hasPrimaryFailure = true;
    } finally {
      page.off('download', onDownload);
      try {
        if (!page.isClosed()) {
          const started = await gate.evaluate((held) => {
            held.release();
            return held.counts().started;
          });
          if (started) {
            await expect.poll(() => gate.evaluate((held) => held.counts().delivered), { timeout: 5000 }).toBe(1);
            await settled();
          }
        }
      } catch (error) {
        cleanupFailure = error;
        hasCleanupFailure = true;
      }
      try {
        await gate.dispose();
      } catch (error) {
        if (!hasCleanupFailure) cleanupFailure = error;
        hasCleanupFailure = true;
      }
    }
    if (hasPrimaryFailure) {
      if (hasCleanupFailure) console.error('Save cleanup did not settle after the test failed', cleanupFailure);
      throw primaryFailure;
    }
    if (hasCleanupFailure) throw cleanupFailure;
  });

  test('a Mirror used on one photo is not carried to the next one', async ({ page }, testInfo) => {
    const mirror = () => page.getByRole('button', { name: 'Mirror Horizontal', exact: true }).click();
    await openA(page, testInfo);
    await addB(page, testInfo);
    await show(page, 0, PIXELS_A, 'A');
    await page.getByTestId('header-edit-menu-button').click();
    await page.getByTestId('edit-menu-free-transform-button').click();
    await mirror();
    await expectCanvas(page, mirrored(PIXELS_A), 'A is mirrored');

    await show(page, 1, PIXELS_B, 'B is as its file');
    await mirror();
    await expectCanvas(page, mirrored(PIXELS_B), 'B is mirrored, and nothing more');
  });

  test('Free Transform and an eye pressed on one photo change nothing on the next', async ({ page }, testInfo) => {
    await openA(page, testInfo);
    await addB(page, testInfo);
    await show(page, 0, PIXELS_A, 'A');
    await page.getByTestId('header-edit-menu-button').click();
    await page.getByTestId('edit-menu-free-transform-button').click();
    const rotate = page.locator('#rotate-slider');
    await expect(rotate).toBeVisible();
    const box = (await rotate.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.7, box.y + box.height / 2, { steps: 4 });
    const chooseB = () => page.evaluate(() => (document.querySelectorAll('[role=tab]')[1] as HTMLElement).click());
    await chooseB();
    await expect(page.getByRole('alert')).toContainText('Finish the current edit');
    await expect(tab(page, 0)).toHaveAttribute('aria-selected', 'true');
    await page.mouse.up();
    await expect(getUndoButton(page)).toBeEnabled();
    await show(page, 1, PIXELS_B, 'B is not turned');
    await expect(getUndoButton(page)).toBeDisabled();
    await tab(page, 0).click();
    await changedCanvas(page, PIXELS_A, 'A is turned');
    await getUndoButton(page).click();
    await expectCanvas(page, PIXELS_A, 'A straight again');
    await expect(getUndoButton(page)).toBeDisabled();

    const eye = (await page.getByRole('button', { name: 'Hide layer' }).boundingBox())!;
    await page.mouse.move(eye.x + eye.width / 2, eye.y + eye.height / 2);
    await page.mouse.down();
    await chooseB();
    await expect(tab(page, 1)).toHaveAttribute('aria-selected', 'true');
    await page.mouse.up();
    await expectCanvas(page, PIXELS_B, 'B stays visible');
    await expect(getUndoButton(page)).toBeDisabled();
    await show(page, 0, PIXELS_A, 'A stays visible');
    await expect(getUndoButton(page)).toBeDisabled();
  });
});
