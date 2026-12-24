import { expect, test, type Page } from './fixtures/extended-test';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup.ts';
import {
  drawLine,
  getWorkspaceCanvas,
  LINE_END_X,
  LINE_END_Y,
  LINE_START_X,
  LINE_START_Y,
  waitForCanvasRedraw,
} from './helpers/canvas-helpers';
import { getUndoButton } from './helpers/history-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';
import { AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-302: an ACCEPTED History state is stored with no further edit, and what is stored is what a reload
 * offers, byte for byte, again after a second reload.
 *
 * Real browser, real IndexedDB, real `useHistory` and real PSD encode: nothing is mocked or held. The unit files
 * `architecture-autosave-revision.test.tsx` and `AutoSaveContext.real-store-navigation.test.tsx` hold a navigation
 * at its publish step and show that a provisional state is never captured, encoded, queued or written; this file
 * is the other half, on the real stack: once the navigation's paint is accepted the state IS written (the end of a
 * navigation renders nothing, so nothing but the provider's own recheck can wake it), and the committed copy is
 * the undone state, not the one before it.
 *
 * The committed copy is read back through the same database and key the app uses (`autosave-storage.ts`). The
 * oracle is independent of the app's own bookkeeping: the history index and the SHA-256 of the stored PSD bytes
 * as IndexedDB holds them.
 *
 * NOT COVERED: a power-loss flush (an IndexedDB commit is logical, not a disk sync), a transaction abort after a
 * successful request (`autosave-storage-native-abort.spec.ts` does that for the storage module; a provider-level
 * run needs an accepted console error for the logged failure), pixel comparison of the recovered canvas, and two
 * tabs on one origin.
 */

interface StoredCopy {
  digest: string;
  savedAt: number;
  documentId: string;
  historyIndex: number;
}

async function readStoredCopy(page: Page): Promise<StoredCopy | null> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const record = await new Promise<{
        buffer: ArrayBuffer;
        metadata: { savedAt: number; documentId: string; historyIndex: number };
      } | null>((resolve, reject) => {
        const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => reject(request.error);
      });
      if (!record) return null;
      const hash = await crypto.subtle.digest('SHA-256', record.buffer);
      const digest = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      const { savedAt, documentId, historyIndex } = record.metadata;
      return { digest, savedAt, documentId, historyIndex };
    } finally {
      db.close();
    }
  });
}

/** A dirty document reloads behind a beforeunload prompt; accept it like a user leaving the page. */
async function reload(page: Page) {
  const accept = (dialog: { type(): string; accept(): Promise<void> }) => {
    if (dialog.type() === 'beforeunload') void dialog.accept();
  };
  page.on('dialog', accept);
  try {
    await page.reload();
  } finally {
    page.off('dialog', accept);
  }
}

const banner = (page: Page) => page.getByTestId('autosave-recovery-banner');

/** The committed copy has reached `historyIndex`; returns it. */
async function storedAt(page: Page, historyIndex: number): Promise<StoredCopy> {
  await expect
    .poll(async () => (await readStoredCopy(page))?.historyIndex ?? -1, {
      message: `the committed copy reaches history index ${historyIndex}`,
      timeout: 30_000,
    })
    .toBe(historyIndex);
  const copy = await readStoredCopy(page);
  if (!copy) throw new Error('the committed copy vanished');
  return copy;
}

test.describe('accepted-state autosave on the real stack', () => {
  test('an accepted Undo is stored with no further edit; a reload offers exactly that copy, again after a second reload', async ({
    page,
  }) => {
    // Two committed strokes and an Undo each wait out the 10 s minimum interval between writes.
    test.setTimeout(AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS);
    await page.goto('/');
    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Workspace canvas has no visible coordinates');

    // History: boot document (0), first stroke (1), second stroke (2); each state is committed in turn.
    await clickToolButton(page, 'draw');
    await drawLine(page, box, LINE_START_X, LINE_START_Y, LINE_END_X, LINE_END_Y);
    await waitForCanvasRedraw(page, box);
    const afterFirstStroke = await storedAt(page, 1);
    await drawLine(page, box, LINE_START_X, LINE_START_Y + 80, LINE_END_X, LINE_END_Y + 80);
    await waitForCanvasRedraw(page, box);
    const afterSecondStroke = await storedAt(page, 2);
    expect(afterSecondStroke.digest, 'the second stroke changed the stored bytes').not.toBe(afterFirstStroke.digest);

    // Later loads boot like production: no development baseline document is opened over the prompt.
    await page.addInitScript((key) => {
      try {
        window.sessionStorage.removeItem(key);
      } catch {
        // Opaque origins have no session storage.
      }
    }, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);

    // The Undo's paint is accepted, the cursor is back at the first stroke, and nothing else is touched.
    await getUndoButton(page).click();
    const afterUndo = await storedAt(page, 1);
    expect(afterUndo.documentId).toBe(afterSecondStroke.documentId);
    expect(afterUndo.digest, 'the stored bytes are the undone state, not the second stroke').not.toBe(
      afterSecondStroke.digest
    );
    // The same document state as before the second stroke, encoded again: a different record, not a stale one.
    expect(afterUndo.savedAt).toBeGreaterThan(afterSecondStroke.savedAt);

    await reload(page);
    await expect(banner(page)).toBeVisible();
    expect(await readStoredCopy(page), 'the reload offers the committed copy untouched').toEqual(afterUndo);

    await page.getByTestId('autosave-recovery-recover-button').click();
    await expect(banner(page)).toBeHidden();

    // Before any later autosave of the recovered document can commit.
    await reload(page);
    await expect(banner(page), 'the copy is offered again after the second reload').toBeVisible();
    expect(await readStoredCopy(page), 'the stored bytes are still the undone state').toEqual(afterUndo);
  });
});
