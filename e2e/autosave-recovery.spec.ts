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
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * PEWORK-66: the autosave recovery copy must outlive Recover. The stored copy is the only durable
 * copy of the crashed work until a newer autosave of the recovered document commits, so a reload
 * straight after Recover must offer the same bytes again. Escape must never delete it; only an
 * explicit Dismiss does.
 *
 * The fixture is a real two-layer dirty document whose autosave has committed to IndexedDB, read
 * back through the same database and key the app uses (`autosave-storage.ts`).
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

/** Two layers, both dirty, with the autosave of that state committed to IndexedDB. */
async function seedTwoLayerDocument(page: Page): Promise<StoredCopy> {
  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Workspace canvas has no visible coordinates');

  // A Draw stroke lands on its own new layer above the white background: two layers, dirty.
  await clickToolButton(page, 'draw');
  await drawLine(page, box, LINE_START_X, LINE_START_Y, LINE_END_X, LINE_END_Y);
  await waitForCanvasRedraw(page, box);
  await expect(page.getByTestId('layer-row')).toHaveCount(2);

  // The stroke must be in the committed copy (history: boot document, stroke).
  await expect
    .poll(async () => (await readStoredCopy(page))?.historyIndex ?? -1, {
      message: 'the dirty two-layer document is autosaved',
      timeout: 20_000,
    })
    .toBe(1);
  const seeded = await readStoredCopy(page);
  if (!seeded) throw new Error('autosave fixture vanished');
  // Later loads boot like production: no development baseline document is opened over the
  // prompt (an ordinary clean open replaces the crashed session and is not what is tested here).
  await page.addInitScript((key) => {
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Opaque origins have no session storage.
    }
  }, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
  return seeded;
}

const banner = (page: Page) => page.getByTestId('autosave-recovery-banner');

test.describe('autosave recovery retention', () => {
  test('a recovered document is offered again, byte for byte, after an immediate second reload', async ({ page }) => {
    const seeded = await seedTwoLayerDocument(page);

    await reload(page);
    await expect(banner(page)).toBeVisible();
    expect(await readStoredCopy(page)).toEqual(seeded);

    await page.getByTestId('autosave-recovery-recover-button').click();
    await expect(banner(page)).toBeHidden();
    await expect(page.getByTestId('layer-row')).toHaveCount(2);

    // Before any replacement autosave of the recovered document can commit.
    await reload(page);
    await expect(banner(page), 'the copy is offered again after the second reload').toBeVisible();
    expect(await readStoredCopy(page), 'the stored bytes are the seeded copy').toEqual(seeded);

    await page.getByTestId('autosave-recovery-recover-button').click();
    await expect(banner(page)).toBeHidden();
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
  });

  test('Escape keeps the copy; an explicit Dismiss deletes it', async ({ page }) => {
    const seeded = await seedTwoLayerDocument(page);

    await reload(page);
    await expect(banner(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(banner(page), 'Escape does not answer the prompt').toBeVisible();
    expect(await readStoredCopy(page)).toEqual(seeded);

    await reload(page);
    await expect(banner(page)).toBeVisible();
    expect(await readStoredCopy(page)).toEqual(seeded);

    await page.getByTestId('autosave-recovery-dismiss-button').click();
    await expect(banner(page)).toBeHidden();
    await expect.poll(() => readStoredCopy(page)).toBeNull();
  });
});
