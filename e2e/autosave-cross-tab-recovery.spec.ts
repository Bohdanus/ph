import { createHash } from 'node:crypto';
import { psdInkBands } from './helpers/psd-reader';
import type { AutosaveMetadata } from '../src/contexts/autosave-storage';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup';
import { expect, test as base, type BrowserContext, type Page } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { ConsolePolice } from './helpers/console-police';
import { acceptDiscardPrompt } from './helpers/discard-prompt';
import { bandCentreY, canvasBands, visibleCanvasBox, waitForBands } from './helpers/history-helpers';
import { AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton } from './helpers/toolbar-helpers';

const banner = (page: Page) => page.getByTestId('autosave-recovery-banner');
const slotNotice = (page: Page) => page.getByTestId('autosave-slot-notice');
const WAITING = 'Another editor tab keeps the recovery copy';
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
        await tab.addInitScript(countSlotOps);
        await tab.addInitScript(
          ({ key, reloadKey, bootWithCanvas }) => {
            localStorage.setItem('lightshopy_landing_viewed', 'true');
            localStorage.setItem('ph.firstUseTourSeen', 'true');
            localStorage.setItem('theme', 'light');
            if (bootWithCanvas && !sessionStorage.getItem(reloadKey)) sessionStorage.setItem(key, '1');
          },
          { key: E2E_DEFAULT_DOCUMENT_STORAGE_KEY, reloadKey: RECOVERY_RELOAD_KEY, bootWithCanvas: startWithCanvas }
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

interface SlotOps {
  reads: number;
  writes: number;
}

function countSlotOps() {
  const ops = { reads: 0, writes: 0 };
  (window as Window & { slotOps?: SlotOps }).slotOps = ops;
  const proto = IDBObjectStore.prototype as unknown as Record<string, (...args: unknown[]) => IDBRequest>;
  const count = (methods: string[], kind: keyof SlotOps) => {
    for (const method of methods) {
      const original = proto[method]!;
      proto[method] = function (this: IDBObjectStore, ...args: unknown[]) {
        if (this.transaction.db.name === 'lightshop-autosave') ops[kind] += 1;
        return original.apply(this, args);
      };
    }
  };
  count(['get', 'getAll', 'getKey', 'count', 'openCursor'], 'reads');
  count(['put', 'add', 'delete', 'clear'], 'writes');
}

const NOTHING: SlotOps = { reads: 0, writes: 0 };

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

/** Waits until the stored copy shows exactly these strokes, and returns it. */
async function waitForStoredStrokes(page: Page, strokes: readonly boolean[]) {
  const observed: { copy: StoredCopy | null } = { copy: null };
  await expect
    .poll(
      async () => {
        observed.copy = await readCopy(page);
        return observed.copy && psdInkBands(observed.copy.psd);
      },
      { message: 'the strokes in the stored copy', timeout: 30_000 }
    )
    .toEqual(strokes);
  return observed.copy!;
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

/** What the tab's own code has asked of the recovery database since it loaded. Read it before any `readCopy` there. */
const slotOps = (page: Page) => page.evaluate(() => (window as Window & { slotOps?: SlotOps }).slotOps);

const canvasDigest = (page: Page) =>
  getWorkspaceCanvas(page).evaluate(async (element) => {
    const canvas = element as HTMLCanvasElement;
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    const digest = await crypto.subtle.digest('SHA-256', pixels);
    return `${canvas.width}x${canvas.height}:${Array.from(new Uint8Array(digest)).join('.')}`;
  });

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

// One tab owns the recovery slot for as long as it is open (PEWORK-1651). A second tab therefore reads, writes and
// offers nothing while the first one lives, and takes the slot over when it closes.
test.describe('PEWORK-1632 two-tab recovery custody', () => {
  test.use({ initialEntry: 'start-page' });
  // A suite budget, not test.setTimeout: the before hook below navigates and has to run on it too.
  test.describe.configure({ timeout: AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(
      ({ bootKey, reloadKey }) => {
        if (!sessionStorage.getItem(reloadKey)) sessionStorage.setItem(bootKey, '1');
      },
      { bootKey: E2E_DEFAULT_DOCUMENT_STORAGE_KEY, reloadKey: RECOVERY_RELOAD_KEY }
    );
    await page.goto('/');
  });

  async function firstStroke(page: Page) {
    await drawInBand(page, 0, [true, false, false]);
    const copy = await waitForCopy(page, 'A commits its first stroke', ({ historyIndex }) => historyIndex === 1);
    expect(psdInkBands(copy.psd)).toEqual([true, false, false]);
    return copy;
  }

  test('a second tab of the same profile gets the copy only after the first one closes, and the same picture', async ({
    browser,
    page,
    context,
    openTab,
  }) => {
    const original = await firstStroke(page);
    const picture = await canvasDigest(page);

    const sameProfile = await openTab(context, false);
    await expect(slotNotice(sameProfile)).toContainText(WAITING);
    await expect(banner(sameProfile)).toBeHidden();
    expect(await slotOps(sameProfile)).toEqual(NOTHING);

    const isolatedContext = await browser.newContext();
    try {
      const isolated = await openTab(isolatedContext, true);
      await expect(getWorkspaceCanvas(isolated)).toBeVisible();
      await expect(banner(isolated)).toBeHidden();
      await expect(slotNotice(isolated)).toBeHidden();
      expect(await readCopy(isolated)).toBeNull();
      expect(copyIdentity(await readCopy(page))).toEqual(copyIdentity(original));
    } finally {
      await isolatedContext.close();
    }

    await page.close();
    await expect(banner(sameProfile)).toBeVisible();
    await expect(slotNotice(sameProfile)).toBeHidden();
    expect(copyIdentity(await readCopy(sameProfile))).toEqual(copyIdentity(original));

    await sameProfile.bringToFront();
    await sameProfile.getByTestId('autosave-recovery-recover-button').click();
    await expect(banner(sameProfile)).toBeHidden();
    const { bands } = await canvasGeometry(sameProfile);
    await waitForBands(sameProfile, bands, [true, false, false], { description: 'B recovered the A stroke' });
    await expect.poll(() => canvasDigest(sameProfile), { message: 'the same bytes A showed' }).toBe(picture);
  });

  test('a second live editor reads and writes nothing while the first one owns the slot', async ({
    page,
    context,
    openTab,
  }) => {
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const peer = await openTab(context, true);
    await expect(slotNotice(peer)).toContainText(WAITING);

    // B draws first: once A's later stroke is checkpointed, B's own checkpoint delay has passed as well.
    await drawInBand(peer, 2, [false, false, true]);
    const copy = await firstStroke(page);
    expect(await slotOps(peer)).toEqual(NOTHING);
    expect(copyIdentity(await readCopy(peer))).toEqual(copyIdentity(copy));
    await expect(banner(peer)).toBeHidden();
    await peer.close();

    await reloadIntoRecovery(page);
    await expect(banner(page)).toBeVisible();
    expect(copyIdentity(await readCopy(page)), 'reloading A still offers A’s copy').toEqual(copyIdentity(copy));
  });

  test('a second editor with unsaved work is offered the first one’s copy, intact, when it takes over', async ({
    page,
    context,
    openTab,
  }) => {
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const peer = await openTab(context, true);
    await expect(slotNotice(peer)).toContainText(WAITING);
    await drawInBand(peer, 2, [false, false, true]);
    const copy = await firstStroke(page);
    expect(await slotOps(peer)).toEqual(NOTHING);

    await page.close();
    await expect(banner(peer)).toBeVisible();
    expect(copyIdentity(await readCopy(peer)), 'A’s copy is intact while it is on offer').toEqual(copyIdentity(copy));
  });

  test('Dismiss in the tab that took over removes the offered copy in one readwrite transaction', async ({
    page,
    context,
    openTab,
  }) => {
    const original = await firstStroke(page);
    const peer = await openTab(context, false);
    await expect(slotNotice(peer)).toContainText(WAITING);
    await page.close();
    await expect(banner(peer)).toBeVisible();

    await pauseDismissCompletion(peer);
    try {
      await peer.getByTestId('autosave-recovery-dismiss-button').click();
      await expect
        .poll(() => dismissObservation(peer))
        .toMatchObject({ mode: 'readwrite', metadata: original.metadata });
      expect(await readCopy(peer), 'the transaction that read the copy has already deleted it').toBeNull();
    } finally {
      await releaseDismiss(peer);
    }
    await expect(banner(peer)).toBeHidden();
    expect(await readCopy(peer)).toBeNull();
  });

  // PEWORK-1651: the tab that took over answers the offer, and from then on the slot keeps that tab's work.
  for (const { answer, strokes } of [
    { answer: 'dismiss', strokes: [false, true, true] },
    { answer: 'recover', strokes: [true, true, false] },
  ] as const) {
    test(`after ${answer} in the tab that took over, its next checkpoint is what a reload offers`, async ({
      page,
      context,
      openTab,
    }) => {
      const original = await firstStroke(page);
      const peer = await openTab(context, true);
      await expect(slotNotice(peer)).toContainText(WAITING);
      await drawInBand(peer, 2, [false, false, true]);

      await page.close();
      await expect(banner(peer)).toBeVisible();
      // Past the autosave delay: the peer's unsaved work must not replace the copy while it is on offer.
      await peer.waitForTimeout(2_500);
      expect(copyIdentity(await readCopy(peer))).toEqual(copyIdentity(original));

      await peer.getByTestId(`autosave-recovery-${answer}-button`).click();
      if (answer === 'recover') await acceptDiscardPrompt(peer);
      await expect(banner(peer)).toBeHidden();
      await drawInBand(peer, 1, strokes);
      const kept = await waitForStoredStrokes(peer, strokes);

      await reloadIntoRecovery(peer);
      await expect(banner(peer)).toBeVisible();
      expect(copyIdentity(await readCopy(peer))).toEqual(copyIdentity(kept));
      await peer.getByTestId('autosave-recovery-recover-button').click();
      await expect(banner(peer)).toBeHidden();
      const { bands } = await canvasGeometry(peer);
      await waitForBands(peer, bands, [...strokes], { description: 'the recovered picture after the second reload' });
    });
  }

  // No supported UI schedule lets a second tab write while a first one is offered a copy, so the two commit orders are
  // asked of the storage functions themselves, in the one tab that owns the slot.
  test('the compare-delete never erases a newer checkpoint, whichever commits first', async ({ page }) => {
    await firstStroke(page);
    const result = await page.evaluate(async () => {
      const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
      const storage = (await load(
        '/src/contexts/autosave-storage.ts'
      )) as typeof import('../src/contexts/autosave-storage');
      const original = (await storage.loadAutosave())!;
      // A later save of different work: its bytes and its time both differ, so neither an altered nor the old record passes.
      const bytes = new Uint8Array(original.buffer.byteLength + 1);
      bytes.set(new Uint8Array(original.buffer));
      bytes[bytes.length - 1] = 1;
      const newer = {
        buffer: bytes.buffer,
        metadata: { ...original.metadata, savedAt: original.metadata.savedAt + 1 },
      };
      const offered = ({ metadata }: { metadata: { savedAt: number } }) =>
        metadata.savedAt === original.metadata.savedAt;
      const describe = async (record: { buffer: ArrayBuffer; metadata: object } | null) =>
        record && {
          metadata: record.metadata,
          digest: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', record.buffer))).join('.'),
        };
      const kept = async () => describe(await storage.loadAutosave());
      const expected = { newer: await describe(newer), original: await describe(original) };

      await storage.saveAutosave(newer);
      const committedFirst = await storage.clearAutosaveIfCurrent(offered);
      const keptAfterFirst = await kept();

      await storage.saveAutosave(original);
      let concurrent: Promise<void> | undefined;
      const committedSecond = await storage.clearAutosaveIfCurrent((record) => {
        concurrent = storage.saveAutosave(newer);
        return offered(record);
      });
      await concurrent;
      return {
        expected,
        committedFirst: committedFirst.status,
        keptAfterFirst,
        committedSecond: committedSecond.status,
        keptAfterSecond: await kept(),
      };
    });
    const { expected, ...outcome } = result;
    expect(expected.newer!.digest, 'the two records differ in their bytes').not.toBe(expected.original!.digest);
    expect(outcome).toEqual({
      committedFirst: 'other-copy',
      keptAfterFirst: expected.newer,
      committedSecond: 'deleted',
      keptAfterSecond: expected.newer,
    });
  });
});
