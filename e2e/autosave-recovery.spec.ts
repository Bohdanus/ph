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
import {
  acceptDiscardPrompt,
  acceptDiscardPromptIfPresent,
  declineDiscardPrompt,
  discardPrompt,
} from './helpers/discard-prompt';
import { AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS } from './helpers/timeouts';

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

const HOLD_STARTUP_CHECK_FLAG = 'pework66.holdStartupCheck';

/**
 * Installs, for every later load, a count of writes to the autosave database and, when the session
 * flag is set, a hold on the app's startup recovery read: the read itself runs and its transaction
 * completes normally, but delivery of the result to the app waits for `window.__releaseStartupCheck()`.
 * Nothing in the app is changed; this only reorders when the app learns what the read found.
 */
async function instrumentAutosaveDatabase(page: Page) {
  await page.addInitScript((flag) => {
    const w = window as unknown as {
      __autosaveWrites: number;
      __startupReadCompleted: boolean;
      __releaseStartupCheck?: () => void;
    };
    w.__autosaveWrites = 0;
    w.__startupReadCompleted = false;
    const countWrites = (name: 'put' | 'add' | 'delete' | 'clear') => {
      const original = IDBObjectStore.prototype[name] as (...args: unknown[]) => IDBRequest;
      (IDBObjectStore.prototype as unknown as Record<string, unknown>)[name] = function (
        this: IDBObjectStore,
        ...args: unknown[]
      ) {
        if (this.transaction.db.name === 'lightshop-autosave') w.__autosaveWrites += 1;
        return original.apply(this, args);
      };
    };
    countWrites('put');
    countWrites('add');
    countWrites('delete');
    countWrites('clear');

    let hold = false;
    try {
      hold = window.sessionStorage.getItem(flag) === '1';
    } catch {
      // Opaque origins have no session storage.
    }
    if (!hold) return;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    w.__releaseStartupCheck = release;
    let first = true;
    const originalTransaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (
      this: IDBDatabase,
      ...args: Parameters<IDBDatabase['transaction']>
    ): IDBTransaction {
      const transaction = originalTransaction.apply(this, args);
      const mode = args[1] ?? 'readonly';
      if (first && this.name === 'lightshop-autosave' && mode === 'readonly') {
        first = false;
        let handler: ((this: IDBTransaction, event: Event) => unknown) | null = null;
        Object.defineProperty(transaction, 'oncomplete', {
          configurable: true,
          get: () => handler,
          set: (value: typeof handler) => {
            handler = value;
          },
        });
        transaction.addEventListener('complete', (event) => {
          w.__startupReadCompleted = true;
          void gate.then(() => handler?.call(transaction, event));
        });
      }
      return transaction;
    };
  }, HOLD_STARTUP_CHECK_FLAG);
}

const autosaveWrites = (page: Page) =>
  page.evaluate(() => (window as unknown as { __autosaveWrites: number }).__autosaveWrites);

/**
 * Seeds the committed two-layer copy A, reloads with the delivery of the startup read held, and opens
 * a new clean document B through File > New while the app still does not know about A.
 */
async function openCleanDocumentWhileCheckIsHeld(page: Page): Promise<StoredCopy> {
  await instrumentAutosaveDatabase(page);
  // Seed A as the other tests do, without the production-boot script (the held check keeps the
  // development baseline document from opening anyway).
  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  const seedBox = await canvas.boundingBox();
  if (!seedBox) throw new Error('Workspace canvas has no visible coordinates');
  await clickToolButton(page, 'draw');
  await drawLine(page, seedBox, LINE_START_X, LINE_START_Y, LINE_END_X, LINE_END_Y);
  await waitForCanvasRedraw(page, seedBox);
  await expect.poll(async () => (await readStoredCopy(page))?.historyIndex ?? -1, { timeout: 20_000 }).toBe(1);
  const seeded = await readStoredCopy(page);
  if (!seeded) throw new Error('autosave fixture vanished');

  await page.evaluate((flag) => window.sessionStorage.setItem(flag, '1'), HOLD_STARTUP_CHECK_FLAG);
  await reload(page);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __startupReadCompleted: boolean }).__startupReadCompleted))
    .toBe(true);
  await expect(banner(page), 'the copy is not offered while its read is held').toBeHidden();

  // The user opens a new, clean document B while the app still does not know about A.
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-new-button').click();
  await expect(page.getByTestId('new-image-dialog')).toBeVisible();
  await page.getByTestId('new-image-dialog-submit-button').click();
  await expect(page.getByTestId('new-image-dialog')).toBeHidden();
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect(page.getByTestId('layer-row'), 'B is a clean one-layer document').toHaveCount(1);
  return seeded;
}

const releaseStartupCheck = (page: Page) =>
  page.evaluate((flag) => {
    window.sessionStorage.removeItem(flag);
    (window as unknown as { __releaseStartupCheck: () => void }).__releaseStartupCheck();
  }, HOLD_STARTUP_CHECK_FLAG);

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

  test('a Text Cancel on a document opened while the startup check is pending keeps the crashed copy', async ({
    page,
  }) => {
    // Seeding waits for a committed autosave and two waits must outlast the autosave debounce.
    test.setTimeout(AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS);
    const seeded = await openCleanDocumentWhileCheckIsHeld(page);

    // An uncommitted text draft makes B dirty; the explicit Cancel discards it (Escape would commit).
    await clickToolButton(page, 'text');
    await expect(page.locator('#text-color')).toBeVisible();
    const box = await getWorkspaceCanvas(page).boundingBox();
    if (!box) throw new Error('Workspace canvas has no visible coordinates');
    await drawLine(page, box, 200, 200, 600, 320);
    const overlay = page.getByTestId('text-edit-overlay');
    await expect(overlay).toBeVisible();
    await overlay.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('draft');
    // Longer than the autosave debounce: an unguarded build writes B here.
    await page.waitForTimeout(2_500);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(overlay).toHaveCount(0);
    await page.waitForTimeout(2_500);

    expect(await autosaveWrites(page), 'nothing was written to or deleted from the slot').toBe(0);
    expect(await readStoredCopy(page), 'the slot still holds the exact crashed copy').toEqual(seeded);

    await releaseStartupCheck(page);
    await expect(banner(page), 'the crashed copy is offered once its read is delivered').toBeVisible();
    expect(await readStoredCopy(page)).toEqual(seeded);
    expect(await autosaveWrites(page)).toBe(0);

    await page.getByTestId('autosave-recovery-recover-button').click();
    // A document made with File > New counts as discardable, exactly as File > Open would ask.
    await acceptDiscardPromptIfPresent(page);
    await expect(banner(page)).toBeHidden();
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
  });

  test('a copy found after work began is kept until answered, and Recover asks before discarding that work', async ({
    page,
  }) => {
    // Seeding waits for a committed autosave and two waits must outlast the autosave debounce.
    test.setTimeout(AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS);
    const seeded = await openCleanDocumentWhileCheckIsHeld(page);

    // Real unsaved work on B before the app learns about A.
    const box = await getWorkspaceCanvas(page).boundingBox();
    if (!box) throw new Error('Workspace canvas has no visible coordinates');
    await clickToolButton(page, 'draw');
    await drawLine(page, box, LINE_START_X, LINE_START_Y, LINE_END_X, LINE_END_Y);
    await waitForCanvasRedraw(page, box);
    await expect(page.getByTestId('layer-row')).toHaveCount(2);

    await releaseStartupCheck(page);
    await expect(banner(page), 'A is offered although B already has unsaved work').toBeVisible();
    await page.waitForTimeout(2_500);
    expect(await autosaveWrites(page), 'B was not autosaved over the offered copy').toBe(0);
    expect(await readStoredCopy(page)).toEqual(seeded);

    await page.getByTestId('autosave-recovery-recover-button').click();
    await expect(discardPrompt(page), 'Recover asks before replacing unsaved work').toBeVisible();
    await declineDiscardPrompt(page);
    await expect(banner(page), 'declining keeps the offer').toBeVisible();
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    expect(await autosaveWrites(page)).toBe(0);
    expect(await readStoredCopy(page)).toEqual(seeded);

    await page.getByTestId('autosave-recovery-recover-button').click();
    await acceptDiscardPrompt(page);
    await expect(banner(page)).toBeHidden();
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
  });
});

/**
 * PEWORK-2050: the offered copy is removed from the database while it is on offer, over work the recovery hold has kept
 * unsaved. Recover reads nothing, so it must take the offer down, say so, and let that work be saved by itself.
 */
test('Recover on a copy that is no longer stored says so, keeps the work and saves it without a further edit', async ({
  page,
}) => {
  test.setTimeout(AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS);
  const seeded = await openCleanDocumentWhileCheckIsHeld(page);
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('Workspace canvas has no visible coordinates');
  await clickToolButton(page, 'draw');
  await drawLine(page, box, LINE_START_X, LINE_START_Y, LINE_END_X, LINE_END_Y);
  await waitForCanvasRedraw(page, box);
  await expect(page.getByTestId('layer-row')).toHaveCount(2);
  await releaseStartupCheck(page);
  await expect(banner(page)).toBeVisible();
  expect(await readStoredCopy(page)).toEqual(seeded);

  // The test itself removes the row, through its own transaction.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction('documents', 'readwrite');
      transaction.objectStore('documents').delete('current');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    db.close();
  });
  expect(await readStoredCopy(page)).toBeNull();
  const testOwnWrites = await autosaveWrites(page);

  await page.getByTestId('autosave-recovery-recover-button').click();
  await acceptDiscardPrompt(page);
  await expect(banner(page)).toBeHidden();
  await expect(page.getByTestId('autosave-copy-gone-notice')).toContainText('no longer stored');
  await expect(page.getByTestId('layer-row'), 'the unsaved work is still the document').toHaveCount(2);

  await expect.poll(() => readStoredCopy(page), { timeout: 20_000 }).not.toBeNull();
  expect(await autosaveWrites(page), 'one save, and no delete by the app').toBe(testOwnWrites + 1);

  // Boot like production from here: the development baseline document would replace the saved work.
  await page.addInitScript((key) => {
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Opaque origins have no session storage.
    }
  }, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
  await reload(page);
  await expect(banner(page), 'the saved work is offered after a reload').toBeVisible();
  await page.getByTestId('autosave-recovery-recover-button').click();
  await expect(banner(page)).toBeHidden();
  await expect(page.getByTestId('layer-row')).toHaveCount(2);
});

/**
 * PEWORK-1569: an open queued behind a blocked delete fires no event at all, so the startup read neither
 * succeeds nor fails. The editor must still come up, and pick the read up when the delete goes through.
 */
test('the editor comes up while the startup read is held by a blocked delete', async ({ context, page }) => {
  test.setTimeout(AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS);
  const holder = await context.newPage();
  await holder.route('**/idb-holder', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>holder</title>' })
  );
  await holder.goto('/idb-holder');
  await holder.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve) => {
      indexedDB.deleteDatabase('lightshop-autosave').onblocked = () => resolve();
    });
    (window as unknown as { releaseDatabase: () => void }).releaseDatabase = () => db.close();
  });

  await page.goto('/');
  await expect(page.getByText('Loading your workspace')).toBeVisible();
  // Longer than STARTUP_CHECK_WAIT_MS, with the delete still blocked.
  await expect(getWorkspaceCanvas(page)).toBeVisible({ timeout: 20_000 });
  // PEWORK-1604: the usable editor says that nothing is being saved for it yet.
  const paused = page.getByText('Automatic recovery saving is paused');
  await expect(paused).toBeVisible();

  await holder.evaluate(() => (window as unknown as { releaseDatabase: () => void }).releaseDatabase());
  await expect(paused).toBeHidden();

  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('Workspace canvas has no visible coordinates');
  await clickToolButton(page, 'draw');
  await drawLine(page, box, LINE_START_X, LINE_START_Y, LINE_END_X, LINE_END_Y);
  // The late read found the slot empty, so the hold is lifted and the new work is autosaved.
  await expect.poll(() => readStoredCopy(page), { timeout: 20_000 }).not.toBeNull();
});
