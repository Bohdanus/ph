import { createHash } from 'node:crypto';
import { readPsd } from 'ag-psd';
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

function psdInkBands(copy: StoredCopy): boolean[] {
  const { width, height, imageData } = readPsd(copy.psd, { useImageData: true });
  if (!imageData || imageData.data.length !== width * height * 4) {
    throw new Error('Recovery PSD has no full-size composite raster');
  }
  const ink = [false, false, false];
  const pixels = imageData.data;
  for (let y = 0; y < height; y++) {
    const band = Math.floor((3 * y) / height);
    if (ink[band]) continue;
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      if (pixels[offset + 3] > 200 && pixels[offset] < 60 && pixels[offset + 1] < 60 && pixels[offset + 2] < 60) {
        ink[band] = true;
        break;
      }
    }
  }
  return ink;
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

async function holdDismissRead(page: Page) {
  await page.evaluate(() => {
    const state = window as Window & { dismissReadCompleted?: boolean; releaseDismissRead?: () => void };
    const begin = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
      const transaction = begin.apply(this, args);
      if (this.name !== 'lightshop-autosave' || transaction.mode !== 'readonly') return transaction;
      IDBDatabase.prototype.transaction = begin;
      let complete: IDBTransaction['oncomplete'] = null;
      Object.defineProperty(transaction, 'oncomplete', {
        configurable: true,
        get: () => complete,
        set: (handler: typeof complete) => {
          complete = handler;
        },
      });
      transaction.addEventListener(
        'complete',
        (event) => {
          state.dismissReadCompleted = true;
          state.releaseDismissRead = () => {
            state.releaseDismissRead = undefined;
            complete?.call(transaction, event);
          };
        },
        { once: true }
      );
      return transaction;
    };
  });
}

const releaseDismissRead = (page: Page) =>
  page.evaluate(() => (window as Window & { releaseDismissRead?: () => void }).releaseDismissRead?.());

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
    expect(psdInkBands(original)).toEqual([true, false, false]);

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
    expect(psdInkBands(a)).toEqual([true, false, false]);
    expect(copyIdentity(await readCopy(peer))).toEqual(copyIdentity(a));
    await expect(banner(peer)).toBeHidden();

    await drawInBand(peer, 2, [false, false, true]);
    const b = await waitForCopy(peer, 'baseline: B commits without answering a recovery prompt', (metadata) => {
      return metadata.historyIndex === 1 && metadata.documentId !== a.metadata.documentId;
    });
    expect(psdInkBands(b)).toEqual([false, false, true]);
    await peer.close();

    await reloadIntoRecovery(page);
    await expect(banner(page)).toBeVisible();
    const offered = await readCopy(page);
    expect(copyIdentity(offered), 'reloading A should still offer A’s committed copy').toEqual(copyIdentity(a));
  });

  test('Dismiss cannot erase a newer checkpoint committed after its comparison read', async ({
    page,
    context,
    openTab,
  }) => {
    await drawInBand(page, 0, [true, false, false]);
    const original = await waitForCopy(page, 'A commits its first stroke', ({ historyIndex }) => historyIndex === 1);
    expect(psdInkBands(original)).toEqual([true, false, false]);

    const peer = await openTab(context, false);
    await expect(banner(peer)).toBeVisible();
    expect(copyIdentity(await readCopy(peer))).toEqual(copyIdentity(original));

    await holdDismissRead(peer);
    await peer.getByTestId('autosave-recovery-dismiss-button').click();
    let newer: StoredCopy;
    try {
      await expect
        .poll(() => peer.evaluate(() => (window as Window & { dismissReadCompleted?: boolean }).dismissReadCompleted), {
          message: 'B finished the real read of the offered copy',
        })
        .toBe(true);
      await drawInBand(page, 2, [true, false, true]);
      newer = await waitForCopy(page, 'A commits a newer checkpoint while the read result is held', (metadata) => {
        return metadata.documentId === original.metadata.documentId && metadata.historyIndex === 2;
      });
      expect(psdInkBands(newer)).toEqual([true, false, true]);
      expect(newer.digest).not.toBe(original.digest);
    } finally {
      await releaseDismissRead(peer);
    }
    await expect(banner(peer)).toBeHidden();
    expect(
      copyIdentity(await readCopy(page)),
      'Dismiss of the original copy must preserve the newer checkpoint'
    ).toEqual(copyIdentity(newer));
  });
});
