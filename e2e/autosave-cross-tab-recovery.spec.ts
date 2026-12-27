import { createHash } from 'node:crypto';
import { psdInkBands } from './helpers/psd-reader';
import type { AutosaveMetadata } from '../src/contexts/autosave-storage';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup';
import { expect, test as base, type BrowserContext, type Page } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { ConsolePolice } from './helpers/console-police';
import { bandCentreY, canvasBands, visibleCanvasBox, waitForBands } from './helpers/history-helpers';
import { AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton } from './helpers/toolbar-helpers';

const banner = (page: Page) => page.getByTestId('autosave-recovery-banner');
const RECOVERY_RELOAD_KEY = 'pework-1632-recovery-reload';

const test = base.extend<{
  openTab: (context: BrowserContext, startWithCanvas: boolean) => Promise<Page>;
}>({
  openTab: async ({ baseURL }, use, testInfo) => {
    if (!baseURL) throw new Error('Editor base URL is required');
    const pages = new Map<Page, ConsolePolice>();
    try {
      await use(async (context, startWithCanvas) => {
        const tab = await context.newPage();
        const police = new ConsolePolice(tab);
        police.attach();
        pages.set(tab, police);
        await tab.addInitScript(
          ({ key, bootWithCanvas }) => {
            localStorage.setItem('lightshopy_landing_viewed', 'true');
            localStorage.setItem('ph.firstUseTourSeen', 'true');
            localStorage.setItem('theme', 'light');
            if (bootWithCanvas) sessionStorage.setItem(key, '1');
          },
          { key: E2E_DEFAULT_DOCUMENT_STORAGE_KEY, bootWithCanvas: startWithCanvas }
        );
        await tab.route('https://www.googletagmanager.com/**', (route) =>
          route.fulfill({ contentType: 'application/javascript', body: '' })
        );
        await tab.goto(baseURL);
        return tab;
      });
    } finally {
      for (const [tab, police] of pages) {
        if (!tab.isClosed()) await tab.close();
        police.assertClean(testInfo);
      }
    }
  },
});

interface StoredCopy {
  metadata: AutosaveMetadata;
  digest: string;
  psd: Buffer;
}

async function readCopy(page: Page): Promise<StoredCopy | null> {
  const snapshot = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('lightshop-autosave', 1);
      open.onupgradeneeded = () => {
        open.transaction?.abort();
        reject(new Error('The editor has not created the autosave database'));
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const record = await new Promise<{ metadata: AutosaveMetadata; buffer: ArrayBuffer } | undefined>(
        (resolve, reject) => {
          const transaction = db.transaction('documents', 'readonly');
          const get = transaction.objectStore('documents').get('current');
          transaction.oncomplete = () => resolve(get.result);
          transaction.onabort = () => reject(transaction.error);
          transaction.onerror = () => reject(transaction.error);
        }
      );
      if (!record) return null;
      return { metadata: record.metadata, psd: Array.from(new Uint8Array(record.buffer)) };
    } finally {
      db.close();
    }
  });
  if (!snapshot) return null;
  const psd = Buffer.from(snapshot.psd);
  return {
    metadata: snapshot.metadata,
    digest: createHash('sha256').update(psd).digest('hex'),
    psd,
  };
}

function copyIdentity(copy: StoredCopy | null) {
  return copy && { metadata: copy.metadata, digest: copy.digest };
}

async function waitForCopy(page: Page, description: string, match: (metadata: AutosaveMetadata) => boolean) {
  const observed: { copy: StoredCopy | null } = { copy: null };
  await expect
    .poll(
      async () => {
        observed.copy = await readCopy(page);
        return observed.copy !== null && match(observed.copy.metadata);
      },
      { message: description, timeout: 30_000 }
    )
    .toBe(true);
  if (!observed.copy) throw new Error('Matched recovery copy was not captured');
  return observed.copy;
}

async function canvasGeometry(page: Page) {
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  const bounds = await canvas.boundingBox();
  const viewport = page.viewportSize();
  if (!bounds || !viewport) throw new Error('No visible canvas geometry');
  const box = visibleCanvasBox(bounds, viewport);
  return { box, bands: canvasBands(box, 3) };
}

async function drawInBand(page: Page, band: number, expectedInk: readonly boolean[]) {
  await page.bringToFront();
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, 'draw');
  const { box, bands } = await canvasGeometry(page);
  const y = bandCentreY(box, band, bands.length);
  await drawLine(page, box, 0.2 * box.width, y, 0.6 * box.width, y, { steps: 12 });
  await waitForBands(page, bands, expectedInk, { description: 'the intended stroke on the live canvas' });
}

async function reloadIntoRecovery(page: Page) {
  await page.evaluate(
    ({ bootKey, reloadKey }) => {
      sessionStorage.removeItem(bootKey);
      sessionStorage.setItem(reloadKey, '1');
    },
    { bootKey: E2E_DEFAULT_DOCUMENT_STORAGE_KEY, reloadKey: RECOVERY_RELOAD_KEY }
  );
  const acceptUnload = (dialog: { type(): string; accept(): Promise<void> }) => {
    if (dialog.type() === 'beforeunload') void dialog.accept();
  };
  page.on('dialog', acceptUnload);
  try {
    await page.reload();
  } finally {
    page.off('dialog', acceptUnload);
  }
}

// Observe the transaction that finishes B's checkpoint attempt. Never wait for B's
// bytes to *replace* A. An exclusive writer that refuses before IDB will need to
// expose its explicit refusal here as a second terminal outcome.
async function observePeerWrite(page: Page) {
  await page.evaluate(() => {
    const state = window as Window & { peerWrite?: string };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args: Parameters<IDBObjectStore['put']>) {
      const request = put.apply(this, args);
      const tx = this.transaction;
      if (tx.db.name === 'lightshop-autosave' && this.name === 'documents' && args[0]?.key === 'current') {
        IDBObjectStore.prototype.put = put;
        tx.addEventListener(
          'complete',
          () => {
            state.peerWrite = 'complete';
          },
          { once: true }
        );
        tx.addEventListener(
          'abort',
          () => {
            state.peerWrite = 'abort';
          },
          { once: true }
        );
      }
      return request;
    };
  });
}

interface DismissProbe {
  observed?: { mode: IDBTransactionMode; metadata: AutosaveMetadata };
  release?: () => void;
}

// Delay delivery to React only after the actual transaction finished. A readonly
// lookup and an atomic readwrite compare/delete both use this exact store and key.
// Nothing keeps a transaction open while the other tab writes.
async function pauseDismissCompletion(page: Page) {
  await page.evaluate(() => {
    const probe: DismissProbe = {};
    (window as Window & { dismissProbe?: DismissProbe }).dismissProbe = probe;
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (key) {
      const request = get.call(this, key);
      const tx = this.transaction;
      if (tx.db.name !== 'lightshop-autosave' || this.name !== 'documents' || key !== 'current') return request;
      IDBObjectStore.prototype.get = get;
      let complete: IDBTransaction['oncomplete'] = null;
      Object.defineProperty(tx, 'oncomplete', {
        configurable: true,
        get: () => complete,
        set: (handler: typeof complete) => {
          complete = handler;
        },
      });
      tx.addEventListener(
        'complete',
        (event) => {
          probe.observed = { mode: tx.mode, metadata: request.result?.metadata };
          probe.release = () => {
            probe.release = undefined;
            complete?.call(tx, event);
          };
        },
        { once: true }
      );
      return request;
    };
  });
}

async function dismissObservation(page: Page) {
  return page.evaluate(() => (window as Window & { dismissProbe?: DismissProbe }).dismissProbe?.observed);
}

const releaseDismiss = (page: Page) =>
  page.evaluate(() => (window as Window & { dismissProbe?: DismissProbe }).dismissProbe?.release?.());

test.describe('PEWORK-1632 two-tab recovery qualification', () => {
  test.use({ initialEntry: 'start-page' });
  test.setTimeout(AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS);

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(
      ({ bootKey, reloadKey }) => {
        if (!sessionStorage.getItem(reloadKey)) sessionStorage.setItem(bootKey, '1');
      },
      { bootKey: E2E_DEFAULT_DOCUMENT_STORAGE_KEY, reloadKey: RECOVERY_RELOAD_KEY }
    );
    await page.goto('/');
  });

  test('a recovery copy is available from the same origin profile only', async ({
    browser,
    page,
    context,
    openTab,
  }) => {
    await drawInBand(page, 0, [true, false, false]);
    const original = await waitForCopy(page, 'A commits its first stroke', ({ historyIndex }) => historyIndex === 1);
    expect(psdInkBands(original.psd)).toEqual([true, false, false]);

    const sameProfile = await openTab(context, false);
    await expect(banner(sameProfile)).toBeVisible();
    expect(copyIdentity(await readCopy(sameProfile))).toEqual(copyIdentity(original));

    const isolatedContext = await browser.newContext();
    try {
      const isolated = await openTab(isolatedContext, true);
      await expect(getWorkspaceCanvas(isolated)).toBeVisible();
      await expect(banner(isolated)).toBeHidden();
      expect(await readCopy(isolated)).toBeNull();
      expect(copyIdentity(await readCopy(page))).toEqual(copyIdentity(original));
    } finally {
      await isolatedContext.close();
    }
  });

  test('a second live editor cannot take over an already committed recovery copy', async ({
    page,
    context,
    openTab,
  }) => {
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const peer = await openTab(context, true);
    await expect(getWorkspaceCanvas(peer)).toBeVisible();

    await drawInBand(page, 0, [true, false, false]);
    const a = await waitForCopy(page, 'A commits its first stroke', ({ historyIndex }) => historyIndex === 1);
    expect(psdInkBands(a.psd)).toEqual([true, false, false]);
    expect(copyIdentity(await readCopy(peer))).toEqual(copyIdentity(a));
    await expect(banner(peer)).toBeHidden();

    await observePeerWrite(peer);
    await drawInBand(peer, 2, [false, false, true]);
    await expect
      .poll(() => peer.evaluate(() => (window as Window & { peerWrite?: string }).peerWrite), {
        message: 'B reached a terminal autosave transaction',
        timeout: 30_000,
      })
      .toBe('complete');
    const seenByB = await readCopy(peer);
    expect(copyIdentity(await readCopy(page))).toEqual(copyIdentity(seenByB));
    if (!seenByB) throw new Error('B left no recovery copy');
    expect.soft(copyIdentity(seenByB), 'B should leave the exact A copy intact').toEqual(copyIdentity(a));
    expect.soft(psdInkBands(seenByB.psd), 'A’s stroke should survive B’s checkpoint').toEqual([true, false, false]);
    await peer.close();

    await reloadIntoRecovery(page);
    await expect(banner(page)).toBeVisible();
    const offered = await readCopy(page);
    expect(copyIdentity(offered), 'reloading A should still offer A’s committed copy').toEqual(copyIdentity(a));
  });

  test('Dismiss preserves a newer checkpoint already committed before comparison', async ({
    page,
    context,
    openTab,
  }) => {
    await drawInBand(page, 0, [true, false, false]);
    const original = await waitForCopy(page, 'A commits its first stroke', ({ historyIndex }) => historyIndex === 1);
    expect(psdInkBands(original.psd)).toEqual([true, false, false]);
    const peer = await openTab(context, false);
    await expect(banner(peer)).toBeVisible();
    expect(copyIdentity(await readCopy(peer))).toEqual(copyIdentity(original));

    await drawInBand(page, 2, [true, false, true]);
    const newer = await waitForCopy(
      page,
      'A commits before B dismisses',
      (metadata) => metadata.documentId === original.metadata.documentId && metadata.historyIndex === 2
    );
    expect(psdInkBands(newer.psd)).toEqual([true, false, true]);
    await pauseDismissCompletion(peer);
    try {
      await peer.getByTestId('autosave-recovery-dismiss-button').click();
      await expect.poll(() => dismissObservation(peer)).toMatchObject({ metadata: newer.metadata });
    } finally {
      await releaseDismiss(peer);
    }
    await expect(banner(peer)).toBeVisible();
    expect(copyIdentity(await readCopy(page))).toEqual(copyIdentity(newer));
    await peer.bringToFront();
    await peer.getByTestId('autosave-recovery-recover-button').click();
    await expect(banner(peer)).toBeHidden();
    const { bands } = await canvasGeometry(peer);
    await waitForBands(peer, bands, [true, false, true], {
      description: 'B recovered both strokes from the newer checkpoint',
    });
  });

  test('Dismiss cannot erase a newer checkpoint committed after its comparison read', async ({
    page,
    context,
    openTab,
  }) => {
    await drawInBand(page, 0, [true, false, false]);
    const original = await waitForCopy(page, 'A commits its first stroke', ({ historyIndex }) => historyIndex === 1);
    expect(psdInkBands(original.psd)).toEqual([true, false, false]);

    const peer = await openTab(context, false);
    await expect(banner(peer)).toBeVisible();
    expect(copyIdentity(await readCopy(peer))).toEqual(copyIdentity(original));

    await pauseDismissCompletion(peer);
    let newer: StoredCopy;
    try {
      await peer.getByTestId('autosave-recovery-dismiss-button').click();
      await expect.poll(() => dismissObservation(peer)).toMatchObject({ metadata: original.metadata });
      const comparison = await dismissObservation(peer);
      // A completed atomic match has already deleted the original. The legacy
      // split path still has its delete ahead of it and must not erase the next write.
      expect(copyIdentity(await readCopy(page))).toEqual(
        comparison?.mode === 'readwrite' ? null : copyIdentity(original)
      );
      await drawInBand(page, 2, [true, false, true]);
      newer = await waitForCopy(page, 'A commits a newer checkpoint while the read result is held', (metadata) => {
        return metadata.documentId === original.metadata.documentId && metadata.historyIndex === 2;
      });
      expect(psdInkBands(newer.psd)).toEqual([true, false, true]);
      expect(newer.digest).not.toBe(original.digest);
    } finally {
      await releaseDismiss(peer);
    }
    await expect(banner(peer)).toBeHidden();
    expect(
      copyIdentity(await readCopy(page)),
      'Dismiss of the original copy must preserve the newer checkpoint'
    ).toEqual(copyIdentity(newer));
  });
});
