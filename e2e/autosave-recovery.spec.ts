import { expect, type Page, test } from './fixtures/extended-test';
import {
  documentToCanvasOffset,
  drawLine,
  getWorkspaceCanvas,
  hasRedPixels,
  type ImageDataResult,
  waitForCanvasPixels,
} from './helpers/canvas-helpers';
import { documentClipInBox } from './helpers/document-sampling';
import { clickToolButton } from './helpers/toolbar-helpers';
import { setForegroundColor } from './helpers/color-helpers';

/**
 * Recovery of unsaved work (King PEWORK-66, P0).
 *
 * Recover used to delete the stored copy as soon as the import finished, so a second reload before
 * the next autosave committed lost the work. Escape shared Dismiss's callback and deleted it too.
 * These run the real app, real IndexedDB and real reloads: the stored record is read back from
 * the browser after every step, not inferred from the UI.
 */

// The square start-page preset. These tests start from the real start page, not the suite's seeded
// 800x600 document: that seed opens a clean new document right after the autosave check, and
// opening a new document is meant to retire the old copy, so it would hide what is tested here.
const DOCUMENT_SIZE = { width: 1080, height: 1080 } as const;
const DOC_LINE_START = { x: 300, y: 540 } as const;
const DOC_LINE_END = { x: 780, y: 540 } as const;
const AUTOSAVE_TIMEOUT_MS = 20_000;

const hasRedPixelsWithMask = async (screenshot: Buffer | ImageDataResult, _mask: unknown): Promise<boolean> =>
  hasRedPixels(screenshot);

/** SHA-256 of the stored autosave bytes plus its savedAt, or null when nothing is stored. */
async function storedCopy(page: Page): Promise<{ digest: string; savedAt: number; historyIndex: number } | null> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (!db.objectStoreNames.contains('documents')) return null;
      const record = await new Promise<
        { buffer: ArrayBuffer; metadata: { savedAt: number; historyIndex: number } } | undefined
      >((resolve, reject) => {
        const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      if (!record) return null;
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', record.buffer));
      return {
        digest: Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join(''),
        savedAt: record.metadata.savedAt,
        historyIndex: record.metadata.historyIndex,
      };
    } finally {
      db.close();
    }
  });
}

const banner = (page: Page) => page.getByTestId('autosave-recovery-banner');

async function drawRedLineAndWaitForAutosave(page: Page) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('the workspace canvas has no box');
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, '#cc0000', true);
  const start = documentToCanvasOffset(box, DOC_LINE_START.x, DOC_LINE_START.y, DOCUMENT_SIZE);
  const end = documentToCanvasOffset(box, DOC_LINE_END.x, DOC_LINE_END.y, DOCUMENT_SIZE);
  await drawLine(page, box, start.x, start.y, end.x, end.y);
  await waitForCanvasPixels(page, documentClipInBox(box, DOCUMENT_SIZE), hasRedPixelsWithMask, {
    description: 'red stroke',
  });
  // A new preset document is itself unsaved and is autosaved, blank, at history step 0, possibly
  // after this stroke started. Wait for the copy that includes the stroke's history step.
  await expect
    .poll(async () => (await storedCopy(page))?.historyIndex ?? -1, { timeout: AUTOSAVE_TIMEOUT_MS })
    .toBeGreaterThan(0);
  const copy = await storedCopy(page);
  if (!copy) throw new Error('no autosave was stored');
  return copy;
}

async function expectRecoveredStroke(page: Page) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('the workspace canvas has no box');
  await waitForCanvasPixels(page, documentClipInBox(box, DOCUMENT_SIZE), hasRedPixelsWithMask, {
    description: 'recovered stroke',
  });
}

test.describe('AutoSave recovery keeps the unsaved work until it is replaced or dismissed', () => {
  test.use({ initialEntry: 'start-page' });
  test.setTimeout(90_000);

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('main-preset-square-button').click();
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('Recover, then an immediate second reload, still offers the same copy', async ({ page }, testInfo) => {
    testInfo.annotations.push({ type: 'browser', description: page.context().browser()?.version() ?? 'unknown' });
    await drawRedLineAndWaitForAutosave(page);

    await page.reload();
    await expect(banner(page)).toBeVisible();
    await page.getByTestId('autosave-recovery-recover-button').click();
    await expect(banner(page)).toBeHidden();
    await expectRecoveredStroke(page);

    // Reload again at once, before any replacement autosave of the recovered document can commit.
    await page.reload();
    await expect(banner(page)).toBeVisible();
    // Usually the very same bytes. If the recovered document's own autosave won the race to the
    // reload, the copy is its replacement, which is also correct; what must never happen is no copy.
    expect(await storedCopy(page)).not.toBeNull();

    await page.getByTestId('autosave-recovery-recover-button').click();
    await expect(banner(page)).toBeHidden();
    await expectRecoveredStroke(page);
  });

  test('Escape keeps the prompt and the bytes; Dismiss deletes the copy', async ({ page }) => {
    const copy = await drawRedLineAndWaitForAutosave(page);

    await page.reload();
    await expect(banner(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(banner(page)).toBeVisible();
    expect(await storedCopy(page)).toEqual(copy);

    await page.reload();
    await expect(banner(page)).toBeVisible();
    expect(await storedCopy(page)).toEqual(copy);

    await page.getByTestId('autosave-recovery-dismiss-button').click();
    await expect(banner(page)).toBeHidden();
    await expect.poll(() => storedCopy(page)).toBeNull();

    await page.reload();
    await expect(page.getByTestId('start-page')).toBeVisible();
    await expect(banner(page)).toBeHidden();
  });
});
