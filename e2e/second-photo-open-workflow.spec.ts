import { copyFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { openFilterGallery } from './helpers/filter-gallery-layers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import {
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
  type ExportFormat,
} from './export/helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

type TestWindow = Window & {
  __neighborMemory?: { fail(): void };
  __secondPhotoBitmapCalls?: number;
  __secondPhotoObjectUrlCalls?: number;
  __secondPhotoExportRelease?: () => void;
  __secondPhotoExportDone?: Promise<void>;
};

/**
 * This test supplies an in-memory ledger and replaces the production admission module, bypassing its feature flag and
 * reviewed-decoder qualification. Its zero-byte outgoing hold satisfies the provider's ownership handshake but does
 * not charge photo A, which enters through ordinary File > Open. The test uses the real editor, PNG header admission,
 * static-file loader, browser decoder, workspace,
 * StoreProvider, carousel, bitmap registry and close path. The test ledger charges B's final RGBA8 bitmap only, so
 * this is integration evidence, not proof of total A+B residency, a safe decoder peak or a production qualification.
 * The production route remains default-off until that qualification exists.
 */
const TEST_ADMISSION_MODULE = `
import { admitPngOpen } from '/src/engine/memory/open-admission.ts';
import { getWorkspaceLedger, openRefusalMessage } from '/src/contexts/open-admission-gate.ts';
import { PNG_HEADER_BYTES } from '/src/engine/memory/png-open-preflight.ts';

export function hasSecondPhotoOpenAdmission() {
  return isSecondPhotoOpenFeatureEnabled() && getWorkspaceLedger() !== null;
}

export function isSecondPhotoOpenFeatureEnabled() {
  return new URL(window.location.href).searchParams.get('secondPhotoTest') === 'enabled';
}

// This spec drives Add Photo only; File > New beside a photo has its own journeys in two-photo-real-journeys.
export function reserveBlankPhoto() {
  return { ok: false, reason: 'unqualified', message: 'This stand-in admits no new blank image.' };
}
export const newPhotoSubmitRefusal = () => 'This stand-in admits no new blank image.';

export async function reserveSecondPhotoOpen(file, outgoingPhoto) {
  if (!isSecondPhotoOpenFeatureEnabled()) {
    return { ok: false, reason: 'unqualified', message: 'The test feature flag is disabled.' };
  }
  const ledger = getWorkspaceLedger();
  if (!ledger) return { ok: false, reason: 'unqualified', message: 'The test workspace ledger is unavailable.' };
  const header = new Uint8Array(await file.slice(0, PNG_HEADER_BYTES).arrayBuffer());
  const result = admitPngOpen(header, ledger, { peakExtraBytes: 0 });
  if (!result.ok) return { ...result, message: openRefusalMessage(result, file.name) };
  let outgoingState = 'open';
  const outgoing = {
    bytes: { photo: 0, workspace: 0 },
    commit(secondDocumentId) {
      if (
        outgoingState !== 'open' ||
        result.pending.state !== 'materialized' ||
        secondDocumentId === outgoingPhoto?.documentId
      ) return false;
      outgoingState = 'committed';
      return true;
    },
    drain() {
      return { ok: true };
    },
    rollback() {
      if (outgoingState !== 'open' || result.pending.state === 'pending') return false;
      outgoingState = 'rolled-back';
      return true;
    },
  };
  return { ...result, outgoing, isCurrent: () => getWorkspaceLedger() === ledger };
}
`;

async function canvasDataUrl(page: Page): Promise<string> {
  return getWorkspaceCanvas(page).evaluate((canvas) => (canvas as HTMLCanvasElement).toDataURL('image/png'));
}

async function settledCanvasDataUrl(page: Page): Promise<string> {
  let previous = await canvasDataUrl(page);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await page.waitForTimeout(100);
    const next = await canvasDataUrl(page);
    if (next === previous) return next;
    previous = next;
  }
  throw new Error('The active document canvas did not settle to identical reads');
}

async function ledgerAvailableBytes(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const moduleUrl = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const { getWorkspaceLedger } = await import(moduleUrl('/src/contexts/open-admission-gate.ts'));
    const ledger = getWorkspaceLedger();
    if (!ledger) throw new Error('The test ledger is not installed');
    return ledger.snapshot().availableBytes;
  });
}

async function bitmapDecodeCalls(page: Page): Promise<number> {
  return page.evaluate(() => (window as TestWindow).__secondPhotoBitmapCalls ?? 0);
}

async function imageObjectUrlCalls(page: Page): Promise<number> {
  return page.evaluate(() => (window as TestWindow).__secondPhotoObjectUrlCalls ?? 0);
}

async function watchImageDecodeBoundaries(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window as TestWindow;
    state.__secondPhotoBitmapCalls = 0;
    state.__secondPhotoObjectUrlCalls = 0;
    const originalBitmap = globalThis.createImageBitmap;
    const originalCreateUrl = URL.createObjectURL;
    globalThis.createImageBitmap = new Proxy(originalBitmap, {
      apply(target, thisArg, args) {
        state.__secondPhotoBitmapCalls = (state.__secondPhotoBitmapCalls ?? 0) + 1;
        return Reflect.apply(target, thisArg, args);
      },
    });
    URL.createObjectURL = new Proxy(originalCreateUrl, {
      apply(target, thisArg, args) {
        state.__secondPhotoObjectUrlCalls = (state.__secondPhotoObjectUrlCalls ?? 0) + 1;
        return Reflect.apply(target, thisArg, args);
      },
    });
  });
}

async function holdPngExport(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const moduleUrl = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const { getExportMemoryPolicy, withExportMemory } = await import(moduleUrl('/src/contexts/export-memory-gate.ts'));
    const policy = getExportMemoryPolicy();
    if (!policy) throw new Error('The test export policy is not installed');
    const state = window as TestWindow;
    const pending = new Promise<void>((resolve) => {
      state.__secondPhotoExportRelease = resolve;
    });
    state.__secondPhotoExportDone = withExportMemory(policy, { width: 64, height: 64 }, () => pending, {
      format: 'image/png',
    });
    return policy.ledger.snapshot().availableBytes;
  });
}

async function drainPngExport(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const state = window as TestWindow;
    if (!state.__secondPhotoExportRelease || !state.__secondPhotoExportDone) {
      throw new Error('The held PNG export is missing');
    }
    state.__secondPhotoExportRelease();
    await state.__secondPhotoExportDone;
    delete state.__secondPhotoExportRelease;
    delete state.__secondPhotoExportDone;
  });
}

/** Takes the memory that showing a neighbour needs, so that the rest of the ledger has room for one photo only. */
async function holdNeighborMemory(page: Page): Promise<void> {
  await page.evaluate(async (bytes) => {
    const { getWorkspaceLedger } = await import(
      new URL('/src/contexts/open-admission-gate.ts', window.location.origin).href
    );
    const held = getWorkspaceLedger().tryReserve(0, bytes);
    if (!held.ok) throw new Error('The test ledger has no room for the neighbour');
    (window as TestWindow).__neighborMemory = held.reservation;
  }, TEST_NEIGHBOR_BYTES);
}

async function returnNeighborMemory(page: Page): Promise<void> {
  await page.evaluate(() => (window as TestWindow).__neighborMemory!.fail());
}

async function openFirstPhoto(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooser).setFiles(filePath);
  // Undo is disabled before the file arrives as well, so wait for the canvas to take the photo's size: a stroke drawn while
  // the photo is still being opened is refused.
  await expect
    .poll(() => getWorkspaceCanvas(page).evaluate((element) => (element as HTMLCanvasElement).width))
    .toBe(64);
  await expect(getUndoButton(page)).toBeDisabled();
}

async function addSecondPhoto(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  const addPhoto = page.getByTestId('header-file-add-photo-button');
  await expect(addPhoto).toBeEnabled();
  await addPhoto.click();
  await (await chooser).setFiles(filePath);
  await expect(page.getByRole('tablist', { name: 'Open photos' })).toBeVisible();
  await expect(page.getByRole('tab')).toHaveCount(2);
}

async function createSameNamePhotos(testInfo: TestInfo): Promise<{ pngA: string; pngB: string }> {
  const root = testInfo.outputPath('same-name-photos');
  const pngA = path.join(root, 'a', 'photo.png');
  const pngB = path.join(root, 'b', 'photo.png');
  await Promise.all([mkdir(path.dirname(pngA), { recursive: true }), mkdir(path.dirname(pngB), { recursive: true })]);
  await copyFile(path.join(testInfo.config.rootDir, 'fixtures/split-half-red-blue.png'), pngA);
  await sharp(pngA).negate({ alpha: false }).png().toFile(pngB);
  return { pngA, pngB };
}

async function drawStroke(page: Page, color: string, verticalPosition: number): Promise<void> {
  const canvas = getWorkspaceCanvas(page);
  const box = await canvas.boundingBox();
  if (!box) throw new Error('The active photo canvas has no visible bounds');
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, color, true);
  await canvas.evaluate((element) => {
    const target = element as HTMLCanvasElement;
    if (target.width === 0 || target.height === 0) throw new Error('The active photo canvas is empty');
  });
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * verticalPosition);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * verticalPosition, { steps: 8 });
  await page.mouse.up();
}

async function documentPixels(page: Page): Promise<{ width: number; height: number; rgba: number[] }> {
  return getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('The active document canvas has no 2D context');
    return {
      width: canvas.width,
      height: canvas.height,
      rgba: Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data),
    };
  });
}

/** The picture in a carousel tile, read back at points given as fractions of its size. */
async function tileColors(page: Page, index: number, points: readonly (readonly [number, number])[]) {
  return page
    .getByRole('tab')
    .nth(index)
    .getByTestId('photo-carousel-thumb')
    .evaluate(async (element, at) => {
      const image = element as HTMLImageElement;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      return {
        longestEdge: Math.max(image.naturalWidth, image.naturalHeight),
        colors: at.map(([x, y]) => {
          const [r, g, b] = context.getImageData(
            Math.floor(x * canvas.width),
            Math.floor(y * canvas.height),
            1,
            1
          ).data;
          // The thumbnail is lossy, so each channel is only told apart as dark or light.
          return [r, g, b].map((channel) => (channel! > 127 ? 1 : 0)).join('');
        }),
      };
    }, points);
}

const PNG_EXPORT: ExportFormat = { label: 'PNG', extension: '.png', verification: 'browser-pixels' };
const TEST_OPEN_LEDGER_BUDGET_BYTES = 64 * 64 * 4;
/** Closing the active photo shows a neighbour of the same size, which is estimated at six of its surfaces. */
const TEST_NEIGHBOR_BYTES = 6 * TEST_OPEN_LEDGER_BUDGET_BYTES;
const TEST_SAVE_LEDGER_BUDGET_BYTES = 2 * 1024 * 1024;

async function setTestWorkspaceLedger(page: Page, budgetBytes: number): Promise<void> {
  await page.evaluate(async (bytes) => {
    const moduleUrl = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const [{ setExportMemoryPolicy }, { WorkspaceMemoryLedger }] = await Promise.all([
      import(moduleUrl('/src/contexts/export-memory-gate.ts')),
      import(moduleUrl('/src/engine/memory/architecture-workspace-memory-ledger.ts')),
    ]);
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(bytes),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
  }, budgetBytes);
}

test.describe('real editor second-photo opening and closing', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.route('**/src/contexts/second-photo-open-admission.ts*', (route) =>
      route.fulfill({ status: 200, contentType: 'text/javascript', body: TEST_ADMISSION_MODULE })
    );
    await page.goto('/?secondPhotoTest=enabled');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await setTestWorkspaceLedger(page, TEST_OPEN_LEDGER_BUDGET_BYTES);
  });

  test('hides Add Photo when the feature flag is off', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('header-file-menu-button').click();
    await expect(page.getByTestId('header-file-add-photo-button')).toHaveCount(0);
  });

  // PEWORK-2049: a locked layer refused the empty stack too, and the draft that left behind kept the workspace closed.
  test('a filter added to a locked layer and deleted again leaves Add Photo working', async ({ page }, testInfo) => {
    const { pngA, pngB } = await createSameNamePhotos(testInfo);
    await openFirstPhoto(page, pngA);
    // The photo's own layer is the Background, which cannot be locked: lock a new one above it.
    await page.getByTestId('layers-new-layer-button').click();
    await page
      .getByRole('button', { name: /^Lock Blank/ })
      .first()
      .click();
    await expect(page.getByRole('button', { name: /^Unlock Blank/ }).first()).toBeVisible();
    await openFilterGallery(page);
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(1);
    await page.getByRole('button', { name: 'Delete Invert' }).click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);

    await addSecondPhoto(page, pngB);
  });

  test('opens B in the mounted editor, switches back to dirty A, then closes B and releases its charge', async ({
    page,
  }, testInfo) => {
    const { pngA, pngB } = await createSameNamePhotos(testInfo);
    await setTestWorkspaceLedger(page, TEST_OPEN_LEDGER_BUDGET_BYTES + TEST_NEIGHBOR_BYTES);
    await holdNeighborMemory(page);

    await openFirstPhoto(page, pngA);
    const cleanA = await settledCanvasDataUrl(page);
    const baselineBytes = await ledgerAvailableBytes(page);

    await drawStroke(page, '#ff0000', 0.5);
    await expect(getUndoButton(page)).toBeEnabled();
    const dirtyA = await settledCanvasDataUrl(page);
    expect(dirtyA, 'drawing on A must change its canvas').not.toBe(cleanA);

    await watchImageDecodeBoundaries(page);
    expect(await holdPngExport(page)).toBe(0);
    const refusedChooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    const refusedAddPhoto = page.getByTestId('header-file-add-photo-button');
    await expect(refusedAddPhoto).toBeEnabled();
    await refusedAddPhoto.click();
    await (await refusedChooser).setFiles(pngB);
    await expect(page.getByRole('status')).toContainText('not enough memory');
    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyA);
    await expect(getUndoButton(page)).toBeEnabled();
    expect(await imageObjectUrlCalls(page), 'refusal should happen before the native Image loader starts').toBe(0);
    expect(await bitmapDecodeCalls(page), 'refusal should happen before ImageBitmap conversion').toBe(0);
    expect(await ledgerAvailableBytes(page)).toBe(0);

    await drainPngExport(page);
    await expect.poll(() => ledgerAvailableBytes(page)).toBe(baselineBytes);

    await addSecondPhoto(page, pngB);
    expect(await bitmapDecodeCalls(page), 'an admitted second photo should reach browser decode').toBeGreaterThan(0);
    expect(
      await imageObjectUrlCalls(page),
      'an admitted photo should use the existing native PNG loader'
    ).toBeGreaterThan(0);
    const tabs = page.getByRole('tab');
    await expect(tabs.nth(0)).toHaveAccessibleName('photo.png (1) unsaved changes');
    await expect(tabs.nth(1)).toHaveAccessibleName('photo.png (2)');
    await expect(tabs.nth(0).getByTestId('photo-carousel-ordinal')).toHaveText('(1)');
    await expect(tabs.nth(1).getByTestId('photo-carousel-ordinal')).toHaveText('(2)');
    const photoBPixels = await settledCanvasDataUrl(page);
    expect(photoBPixels, 'the second PNG must show its own distinct pixels').not.toBe(cleanA);
    const expectedB = await sharp(pngB).ensureAlpha().raw().toBuffer();
    const actualB = await documentPixels(page);
    expect(actualB).toMatchObject({ width: 64, height: 64 });
    expect(actualB.rgba, 'the opened document pixels must equal the selected PNG exactly').toEqual(
      Array.from(expectedB)
    );
    const expectedCharge = actualB.width * actualB.height * 4;
    expect(await ledgerAvailableBytes(page)).toBe(baselineBytes - expectedCharge);
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => canvasDataUrl(page)).toBe(photoBPixels);
    await expect(getUndoButton(page)).toBeDisabled();

    await drawStroke(page, '#00ff00', 0.65);
    await expect(getUndoButton(page)).toBeEnabled();
    const dirtyB = await settledCanvasDataUrl(page);
    expect(dirtyB, 'an edit to B must change B').not.toBe(photoBPixels);
    await getUndoButton(page).click();
    await expect.poll(() => canvasDataUrl(page)).toBe(photoBPixels);
    await expect(getRedoButton(page)).toBeEnabled();
    await getRedoButton(page).click();
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyB);

    // Showing A needs memory too: without it B stays on screen, unchanged.
    await tabs.nth(0).click();
    await expect(page.getByRole('alert')).toContainText('Not enough memory to open');
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    expect(await canvasDataUrl(page)).toBe(dirtyB);

    await returnNeighborMemory(page);
    await tabs.nth(0).click();
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyA);
    await expect(getUndoButton(page)).toBeEnabled();

    await tabs.nth(1).click();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyB);
    await expect(getUndoButton(page)).toBeEnabled();
    // The switch gives its memory back once B is painted; only then can it be held again.
    await expect.poll(() => ledgerAvailableBytes(page)).toBe(TEST_NEIGHBOR_BYTES);
    await holdNeighborMemory(page);
    const closeB = page.getByRole('button', { name: 'Close photo.png (2) and discard unsaved changes' });
    await closeB.click();
    await page.waitForTimeout(300);
    await expect(tabs, 'without memory for its neighbour the active photo stays open').toHaveCount(2);
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    expect(await canvasDataUrl(page)).toBe(dirtyB);

    await returnNeighborMemory(page);
    await closeB.click();

    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyA);
    await expect(getUndoButton(page)).toBeEnabled();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => ledgerAvailableBytes(page)).toBe(baselineBytes + TEST_NEIGHBOR_BYTES);
  });

  test('each open photo has its own picture on its tile, refreshed by its own edits only', async ({
    page,
  }, testInfo) => {
    const { pngA, pngB } = await createSameNamePhotos(testInfo);
    await setTestWorkspaceLedger(page, TEST_OPEN_LEDGER_BUDGET_BYTES + TEST_NEIGHBOR_BYTES);
    await openFirstPhoto(page, pngA);
    await addSecondPhoto(page, pngB);

    // Left and right of the upper part of each photo: red and blue for A, their negatives for B.
    const halves = [
      [0.25, 0.2],
      [0.75, 0.2],
    ] as const;
    await expect(page.getByRole('tablist').getByTestId('photo-carousel-thumb')).toHaveCount(2);
    await expect.poll(() => tileColors(page, 0, halves)).toEqual({ longestEdge: 64, colors: ['100', '001'] });
    await expect.poll(() => tileColors(page, 1, halves)).toEqual({ longestEdge: 64, colors: ['011', '110'] });

    const tabs = page.getByRole('tab');
    await tabs.nth(0).click();
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    const stroke = [[0.4, 0.5]] as const;
    expect((await tileColors(page, 0, stroke)).colors).toEqual(['100']);
    await drawStroke(page, '#00ff00', 0.5);
    await expect.poll(async () => (await tileColors(page, 0, stroke)).colors).toEqual(['010']);
    expect((await tileColors(page, 1, halves)).colors).toEqual(['011', '110']);
    // A History step repaints by another route; the tile follows it too.
    await getUndoButton(page).click();
    await expect.poll(async () => (await tileColors(page, 0, stroke)).colors).toEqual(['100']);
    await getRedoButton(page).click();
    await expect.poll(async () => (await tileColors(page, 0, stroke)).colors).toEqual(['010']);

    await tabs.nth(1).click();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    expect((await tileColors(page, 0, stroke)).colors).toEqual(['010']);
    expect((await tileColors(page, 1, halves)).colors).toEqual(['011', '110']);
  });

  test('closing a dirty parked photo leaves the dirty active photo and its history intact', async ({
    page,
  }, testInfo) => {
    const { pngA, pngB } = await createSameNamePhotos(testInfo);
    await openFirstPhoto(page, pngA);
    const baselineBytes = await ledgerAvailableBytes(page);
    await drawStroke(page, '#ff0000', 0.4);
    const dirtyA = await settledCanvasDataUrl(page);

    await addSecondPhoto(page, pngB);
    await drawStroke(page, '#00ff00', 0.7);
    const dirtyB = await settledCanvasDataUrl(page);
    await expect(getUndoButton(page)).toBeEnabled();
    await expect.poll(() => ledgerAvailableBytes(page)).toBe(baselineBytes - 64 * 64 * 4);

    await page.getByRole('tab', { name: 'photo.png (1) unsaved changes' }).hover();
    await page.getByRole('button', { name: 'Close photo.png (1) and discard unsaved changes' }).click();
    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyB);
    await expect(getUndoButton(page)).toBeEnabled();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(dirtyA, 'the parked photo was independently edited before it was discarded').not.toBe(dirtyB);
  });

  test('manual Save exports the active photo and leaves the parked photo unchanged', async ({ page }, testInfo) => {
    const { pngA, pngB } = await createSameNamePhotos(testInfo);
    await openFirstPhoto(page, pngA);
    await setTestWorkspaceLedger(page, TEST_SAVE_LEDGER_BUDGET_BYTES);
    await drawStroke(page, '#ff0000', 0.4);
    const dirtyA = await documentPixels(page);
    const dirtyAUrl = await settledCanvasDataUrl(page);

    await addSecondPhoto(page, pngB);
    await drawStroke(page, '#00ff00', 0.7);
    const dirtyB = await documentPixels(page);
    const dirtyBUrl = await settledCanvasDataUrl(page);

    await openSaveDialog(page);
    await fillSaveDialog(page, 'saved-photo-b', PNG_EXPORT.label);
    const download = await submitSaveDialogForDownload(page, PNG_EXPORT);
    const savedPath = testInfo.outputPath('saved-photo-b.png');
    await download.saveAs(savedPath);
    const savedB = await sharp(await readFile(savedPath))
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(savedB.info).toMatchObject({ width: dirtyB.width, height: dirtyB.height, channels: 4 });
    expect(Array.from(savedB.data), 'manual Save must export the active photo B exactly').toEqual(dirtyB.rgba);

    const tabs = page.getByRole('tab');
    const titles = page.getByTestId('photo-carousel').getByTestId('photo-carousel-caption');
    await expect(titles, 'the accepted name titles B only').toHaveText(['photo.png', 'saved-photo-b']);
    await tabs.nth(0).click();
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyAUrl);
    expect(await documentPixels(page), 'saving B must not change parked photo A').toEqual(dirtyA);
    await tabs.nth(1).click();
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyBUrl);
    expect(await documentPixels(page), 'switching back must preserve B after Save').toEqual(dirtyB);
  });
});
