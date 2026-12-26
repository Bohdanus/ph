import { expect, test, type Page } from './fixtures/extended-test';
import type { AutosaveMetadata } from '../src/contexts/autosave-storage';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup.ts';
import { drawLine, getWorkspaceCanvas, type BoundingBox } from './helpers/canvas-helpers';
import {
  bandCentreY,
  canvasBands,
  getRedoButton,
  getUndoButton,
  visibleCanvasBox,
  waitForBands,
  type CanvasBand,
} from './helpers/history-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';
import { AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-1609: the editor's actual autosave provider writes real PSD bytes. Abort
 * only the chosen accepted revision's native transaction AFTER its put succeeds.
 * Neither the provider nor storage API is mocked. The storage-module test alone
 * cannot establish that the mounted editor remains dirty and recoverable.
 */
interface Copy {
  metadata: AutosaveMetadata;
  digest: string;
}

interface WriteTrace {
  documentId: string;
  historyIndex: number;
  events: string[];
}

interface Monitor {
  writes: WriteTrace[];
  abortTarget: { documentId: string; historyIndex: number } | null;
  restore: () => void;
}

type MonitoredWindow = Window & { pe1609Monitor?: Monitor };

async function installMonitor(page: Page) {
  await page.evaluate(() => {
    const host = window as MonitoredWindow;
    const original = IDBObjectStore.prototype.put;
    const monitor: Monitor = {
      writes: [],
      abortTarget: null,
      restore: () => {
        IDBObjectStore.prototype.put = original;
        delete host.pe1609Monitor;
      },
    };
    host.pe1609Monitor = monitor;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      const request = key === undefined ? original.call(this, value) : original.call(this, value, key);
      const candidate = value as { key?: string; metadata?: AutosaveMetadata } | null;
      const metadata = candidate?.metadata;
      if (
        this.transaction.db.name !== 'lightshop-autosave' ||
        this.name !== 'documents' ||
        this.transaction.mode !== 'readwrite' ||
        candidate?.key !== 'current' ||
        !metadata
      ) {
        return request;
      }

      const trace: WriteTrace = {
        documentId: metadata.documentId,
        historyIndex: metadata.historyIndex,
        events: ['put'],
      };
      monitor.writes.push(trace);
      const transaction = this.transaction;
      const target = monitor.abortTarget;
      const abort = target !== null && target.documentId === metadata.documentId && target.historyIndex === metadata.historyIndex;
      if (abort) monitor.abortTarget = null;
      transaction.addEventListener('complete', () => trace.events.push('complete'), { once: true });
      transaction.addEventListener('abort', () => trace.events.push('abort'), { once: true });
      request.addEventListener(
        'success',
        () => {
          trace.events.push('request-success');
          if (abort) transaction.abort();
        },
        { once: true }
      );
      return request;
    };
  });
}

async function writes(page: Page): Promise<WriteTrace[]> {
  return page.evaluate(() => (window as MonitoredWindow).pe1609Monitor?.writes ?? []);
}

async function readCopy(page: Page): Promise<Copy | null> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('lightshop-autosave', 1);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
      open.onupgradeneeded = () => open.transaction?.abort();
    });
    try {
      const record = await new Promise<{ metadata: AutosaveMetadata; buffer: ArrayBuffer } | null>(
        (resolve, reject) => {
          const transaction = db.transaction('documents', 'readonly');
          const request = transaction.objectStore('documents').get('current');
          transaction.oncomplete = () => resolve(request.result ?? null);
          transaction.onabort = () => reject(transaction.error);
          transaction.onerror = () => reject(transaction.error);
        }
      );
      if (!record) return null;
      const hash = await crypto.subtle.digest('SHA-256', record.buffer);
      return {
        metadata: record.metadata,
        digest: [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
      };
    } finally {
      db.close();
    }
  });
}

async function committedAt(page: Page, historyIndex: number): Promise<Copy> {
  let copy: Copy | null = null;
  await expect
    .poll(
      async () => {
        copy = await readCopy(page);
        return copy?.metadata.historyIndex ?? -1;
      },
      { timeout: 30_000, message: 'exact committed autosave history index' }
    )
    .toBe(historyIndex);
  if (!copy) throw new Error('No committed record');
  return copy;
}

async function canvas(page: Page) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  const viewport = page.viewportSize();
  if (!box || !viewport) throw new Error('No visible workspace canvas');
  const visible = visibleCanvasBox(box, viewport);
  return { box: visible, bands: canvasBands(visible, 3) };
}

async function stroke(page: Page, box: BoundingBox, bands: readonly CanvasBand[], index: number) {
  const y = bandCentreY(box, index, bands.length);
  await drawLine(page, box, box.width * 0.2, y, box.width * 0.6, y, { steps: 12 });
}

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

async function recover(page: Page, expected: Copy, bandsExpected: boolean[]) {
  const banner = page.getByTestId('autosave-recovery-banner');
  await reload(page);
  await expect(banner).toBeVisible();
  expect(await readCopy(page)).toEqual(expected);
  await page.getByTestId('autosave-recovery-recover-button').click();
  await expect(banner).toBeHidden();
  await waitForBands(page, (await canvas(page)).bands, bandsExpected, { description: 'recovered PSD pixels' });
}

async function prepareAbort(page: Page) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await installMonitor(page);
  const { box, bands } = await canvas(page);
  await clickToolButton(page, 'draw');
  await stroke(page, box, bands, 0);
  await waitForBands(page, bands, [true, false, false], { description: 'first accepted stroke' });
  await committedAt(page, 1);
  await stroke(page, box, bands, 1);
  await waitForBands(page, bands, [true, true, false], { description: 'accepted A' });
  const a = await committedAt(page, 2);
  await expect.poll(async () => (await writes(page)).filter((w) => w.historyIndex === 2)).toEqual([
    { documentId: a.metadata.documentId, historyIndex: 2, events: ['put', 'request-success', 'complete'] },
  ]);

  await page.evaluate((documentId) => {
    const monitor = (window as MonitoredWindow).pe1609Monitor;
    if (!monitor) throw new Error('Native write monitor missing');
    monitor.abortTarget = { documentId, historyIndex: 3 };
  }, a.metadata.documentId);

  const diagnostics: string[] = [];
  const onConsole = (message: { type(): string; text(): string }) => {
    if (message.type() === 'error' && message.text().startsWith('AutoSave: Failed to serialize or store document')) {
      diagnostics.push(message.text());
    }
  };
  page.on('console', onConsole);
  try {
    await stroke(page, box, bands, 2);
    await waitForBands(page, bands, [true, true, true], { description: 'accepted B remains visible' });
    await expect
      .poll(async () => (await writes(page)).filter((w) => w.historyIndex === 3), { timeout: 30_000 })
      .toEqual([{ documentId: a.metadata.documentId, historyIndex: 3, events: ['put', 'request-success', 'abort'] }]);
    await expect.poll(() => diagnostics.length).toBe(1);
    expect(diagnostics[0]).toContain('Autosave save transaction aborted');
    expect(await readCopy(page), 'abort leaves all metadata and PSD digest of A unchanged').toEqual(a);
    await waitForBands(page, bands, [true, true, true], { description: 'B survives storage failure in the editor' });
    expect(
      await page.evaluate(() => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      }),
      'the editor still has discardable work after the abort'
    ).toBe(true);
    return { a, bands };
  } finally {
    page.off('console', onConsole);
  }
}

async function stopMonitoring(page: Page) {
  await page.evaluate(() => (window as MonitoredWindow).pe1609Monitor?.restore());
}

async function bootWithoutDefaultDocument(page: Page) {
  await page.addInitScript((key) => {
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Opaque origins have no session storage.
    }
  }, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
}

test('native provider abort preserves A across two recoveries', async ({ page }) => {
  test.setTimeout(AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS);
  let a: Copy;
  try {
    ({ a } = await prepareAbort(page));
  } finally {
    await stopMonitoring(page);
  }
  await bootWithoutDefaultDocument(page);
  await recover(page, a, [true, true, false]);
  await recover(page, a, [true, true, false]);
});

test('native provider abort does not acknowledge the same reaccepted B', async ({ page }) => {
  test.setTimeout(AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS);
  let b: Copy;
  try {
    const { a, bands } = await prepareAbort(page);
    // Explicit user navigation, not a demanded automatic retry. Undo returns to
    // stored A, then Redo reaccepts the same B cursor/branch. A false B ACK must
    // not suppress its next actual write.
    await getUndoButton(page).click();
    await waitForBands(page, bands, [true, true, false], { description: 'return to A' });
    expect(await readCopy(page)).toEqual(a);
    await getRedoButton(page).click();
    await waitForBands(page, bands, [true, true, true], { description: 'reaccept B' });
    b = await committedAt(page, 3);
    expect(b.metadata.documentId).toBe(a.metadata.documentId);
    expect(b.digest).not.toBe(a.digest);
    await expect.poll(async () => (await writes(page)).filter((w) => w.historyIndex === 3)).toEqual([
      { documentId: a.metadata.documentId, historyIndex: 3, events: ['put', 'request-success', 'abort'] },
      { documentId: a.metadata.documentId, historyIndex: 3, events: ['put', 'request-success', 'complete'] },
    ]);
  } finally {
    await stopMonitoring(page);
  }
  await bootWithoutDefaultDocument(page);
  await recover(page, b, [true, true, true]);
});

test('native provider abort permits a newer accepted revision to persist', async ({ page }) => {
  test.setTimeout(AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS);
  let c: Copy;
  try {
    const { a, bands } = await prepareAbort(page);
    await getUndoButton(page).click();
    await waitForBands(page, bands, [true, true, false], { description: 'return to A' });
    await getUndoButton(page).click();
    await waitForBands(page, bands, [true, false, false], { description: 'accept C at earlier cursor' });
    c = await committedAt(page, 1);
    expect(c.metadata.documentId).toBe(a.metadata.documentId);
    expect(c.metadata.savedAt).toBeGreaterThan(a.metadata.savedAt);
    expect(c.digest).not.toBe(a.digest);
    expect((await writes(page)).filter((w) => w.historyIndex === 3)).toEqual([
      { documentId: a.metadata.documentId, historyIndex: 3, events: ['put', 'request-success', 'abort'] },
    ]);
    expect((await writes(page)).filter((w) => w.historyIndex === 1).at(-1)?.events).toEqual([
      'put',
      'request-success',
      'complete',
    ]);
  } finally {
    await stopMonitoring(page);
  }
  await bootWithoutDefaultDocument(page);
  await recover(page, c, [true, false, false]);
});
