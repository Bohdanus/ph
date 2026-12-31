import path from 'node:path';
import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getUndoButton } from './helpers/history-helpers';
import { AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * A browser may close an IndexedDB connection under the page: the database is deleted by clearing site data, or the
 * storage backend drops it (Safari after backgrounding). Autosave opened its connection once, so every later save then
 * failed with only a console message until the page was reloaded.
 */
const historyRows = (page: Page) => page.getByTitle('Click to go back to this state');

/** The history position of the stored recovery copy, or -1 when the slot is empty. */
async function storedHistoryIndex(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<number>((resolve, reject) => {
        const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
        request.onsuccess = () => resolve(request.result?.metadata.historyIndex ?? -1);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
}

test.describe('autosave after the browser closes its database connection', () => {
  test.describe.configure({ timeout: AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS });

  test('the next edit is saved again, without a reload', async ({ page }, testInfo) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-open-button').click();
    await expectNoDiscardPrompt(page);
    await (await chooser).setFiles(path.join(testInfo.config.rootDir, 'fixtures/landscape-photo.jpg'));
    await expect.poll(() => readWorkspaceDocumentSize(page, 'JPEG open')).toEqual({ width: 960, height: 640 });
    await expect(historyRows(page)).toHaveCount(1);

    await page.getByTestId('layers-new-layer-button').click();
    await expect(historyRows(page)).toHaveCount(2);
    await expect.poll(() => storedHistoryIndex(page), { message: 'the edit is autosaved', timeout: 30_000 }).toBe(1);

    // Deletes the database the way "Clear site data" does, which closes the app's connection from the browser side.
    const session = await page.context().newCDPSession(page);
    await session.send('Storage.clearDataForOrigin', {
      origin: new URL(page.url()).origin,
      storageTypes: 'indexeddb',
    });
    await expect.poll(() => storedHistoryIndex(page), { message: 'the slot is empty' }).toBe(-1);

    await getUndoButton(page).click();
    await expect.poll(() => storedHistoryIndex(page), { message: 'the Undo is autosaved', timeout: 30_000 }).toBe(0);
  });
});
