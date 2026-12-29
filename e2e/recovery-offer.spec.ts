// PEWORK-1796: the start-up recovery offer through the real editor, and what it reads from IndexedDB.
//
// The first block is behaviour any change to recovery storage has to keep. The second is a contract that is not met
// yet: today the offer, Dismiss and a refused Recover each load the whole stored record, pixels included, to look at
// its metadata. CI rejects expected failures in e2e, so those cases are declared only when asked for:
//   PH_RECOVERY_CONTRACT=1 npm run test:e2e -- e2e/recovery-offer.spec.ts
// Once start-up and Dismiss read metadata alone, drop the condition.
import { type Locator, type Page } from '@playwright/test';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup';
import { expect, test } from './fixtures/extended-test';
import { getWorkspaceCanvas, measureInk } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

interface StoredCopy {
  savedAt: number;
  documentRevision: number | undefined;
  byteLength: number;
  checksum: number;
}

interface RecoveryProbe {
  /** Binary bytes of each autosave result the page has been handed since this load. */
  delivered: () => number[];
  stored: () => Promise<StoredCopy | null>;
  /** What another writer would leave: the same slot holding a newer copy. */
  replace: () => Promise<StoredCopy>;
}

declare global {
  interface Window {
    recoveryProbe: RecoveryProbe;
  }
}

/** Runs before the app. Its own reads go through the untouched getter, so they are never counted. */
function installRecoveryProbe(defaultDocumentKey: string): void {
  // The shared fixture has the development build open a blank document once start-up is over, which replaces the offer
  // under test and deletes its copy. A real visit does not, so this load goes without it.
  window.sessionStorage.removeItem(defaultDocumentKey);
  const delivered: number[] = [];
  const counted = new WeakMap<object, unknown>();
  const binaryBytes = (value: unknown, seen: Set<unknown>): number => {
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
    if (value instanceof Blob) return value.size;
    if (!value || typeof value !== 'object' || seen.has(value)) return 0;
    seen.add(value);
    return Object.values(value).reduce<number>((total, child) => total + binaryBytes(child, seen), 0);
  };
  const databaseOf = (source: unknown) => {
    if (source instanceof IDBObjectStore) return source.transaction.db.name;
    if (source instanceof IDBIndex) return source.objectStore.transaction.db.name;
    return null;
  };
  const rawResult = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'result')!.get!;
  // Both ways a stored value reaches the page, whatever call asked for it.
  const watch = (prototype: object, property: string) => {
    const get = Object.getOwnPropertyDescriptor(prototype, property)!.get!;
    Object.defineProperty(prototype, property, {
      configurable: true,
      get(this: IDBRequest) {
        const value: unknown = get.call(this);
        if (counted.get(this) !== value && databaseOf(this.source) === 'lightshop-autosave') {
          const bytes = binaryBytes(value, new Set());
          if (bytes > 0) {
            counted.set(this, value);
            delivered.push(bytes);
          }
        }
        return value;
      },
    });
  };
  watch(IDBRequest.prototype, 'result');
  watch(IDBCursorWithValue.prototype, 'value');

  type Row = { key: string; metadata: { savedAt: number; documentRevision?: number }; buffer: ArrayBuffer };
  const request = <T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest) =>
    new Promise<T>((resolve, reject) => {
      const open = indexedDB.open('lightshop-autosave');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = rawResult.call(open) as IDBDatabase;
        const transaction = db.transaction('documents', mode);
        const operation = act(transaction.objectStore('documents'));
        transaction.oncomplete = () => {
          resolve(rawResult.call(operation) as T);
          db.close();
        };
        transaction.onabort = () => {
          reject(transaction.error);
          db.close();
        };
      };
    });
  const row = () => request<Row | undefined>('readonly', (store) => store.get('current'));
  const describe = ({ metadata, buffer }: Row): StoredCopy => ({
    savedAt: metadata.savedAt,
    documentRevision: metadata.documentRevision,
    byteLength: buffer.byteLength,
    checksum: new Uint8Array(buffer).reduce(
      (sum, byte, index) => (sum + byte * ((index % 251) + 1)) % 1_000_000_007,
      0
    ),
  });

  window.recoveryProbe = {
    delivered: () => [...delivered],
    stored: async () => {
      const current = await row();
      return current ? describe(current) : null;
    },
    replace: async () => {
      const current = (await row())!;
      // Same pixels, so it would open: only its identity says it is not the copy on offer.
      const next: Row = {
        ...current,
        metadata: {
          ...current.metadata,
          savedAt: current.metadata.savedAt + 60_000,
          documentRevision: (current.metadata.documentRevision ?? 0) + 1,
        },
      };
      await request('readwrite', (store) => store.put(next));
      return describe(next);
    },
  };
}

/** Ink in a small box at the middle of the canvas: on the stroke, well inside the paper. */
const inkOf = async (page: Page) => {
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  return measureInk(
    await page.screenshot({
      clip: { x: box.x + box.width * 0.48, y: box.y + box.height * 0.5 - 8, width: 20, height: 16 },
    })
  );
};
const banner = (page: Page) => page.getByTestId('autosave-recovery-banner');
const recoverButton = (page: Page) => page.getByTestId('autosave-recovery-recover-button');
const dismissButton = (page: Page) => page.getByTestId('autosave-recovery-dismiss-button');
/**
 * Presses a button on an offer whose copy has been replaced, and waits until the offer speaks for the newer one. The
 * banner and its buttons look ready before the click has been handled, so only its new time says the refusal is over.
 */
async function pressReplacedOffer(page: Page, button: Locator): Promise<StoredCopy> {
  const offered = await banner(page).innerText();
  const newer = await page.evaluate(() => window.recoveryProbe.replace());
  await button.click();
  await expect(banner(page)).not.toHaveText(offered, { useInnerText: true });
  await expect(button).toBeEnabled();
  return newer;
}
const stored = (page: Page) => page.evaluate(() => window.recoveryProbe.stored());
const delivered = (page: Page) => page.evaluate(() => window.recoveryProbe.delivered());

async function hasStoredCopy(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const url = '/src/contexts/autosave-storage.ts';
    const storage = (await import(/* @vite-ignore */ url)) as typeof import('../src/contexts/autosave-storage');
    return storage.hasAutosave();
  });
}

/** Draws one stroke, waits for its recovery copy, then reloads into the offer with the probe installed. */
async function reloadIntoOffer(page: Page): Promise<StoredCopy> {
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  expect(await inkOf(page), 'a blank document has no ink to mistake for the stroke').toBeNull();
  await clickToolButton(page, 'draw');
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => hasStoredCopy(page), { timeout: 15_000 }).toBe(true);

  await page.addInitScript(installRecoveryProbe, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
  await page.reload();
  await expect(banner(page)).toBeVisible();
  const copy = await stored(page);
  expect(copy?.byteLength).toBeGreaterThan(0);
  return copy!;
}

test.describe('the start-up recovery offer', () => {
  test('Recover opens the offered copy and reads it after the click', async ({ page }) => {
    const copy = await reloadIntoOffer(page);
    const before = (await delivered(page)).length;

    await recoverButton(page).click();

    await expect(banner(page)).toBeHidden();
    await expect.poll(() => inkOf(page), 'the recovered document shows the stroke').not.toBeNull();
    expect((await delivered(page)).slice(before)).toContain(copy.byteLength);
  });

  test('Dismiss removes the offered copy', async ({ page }) => {
    await reloadIntoOffer(page);

    await dismissButton(page).click();

    await expect(banner(page)).toBeHidden();
    await expect.poll(() => stored(page)).toBeNull();
  });

  for (const [name, press] of [
    ['Dismiss', dismissButton],
    ['Recover', recoverButton],
  ] as const) {
    test(`${name} keeps a newer copy that replaced the offered one`, async ({ page }) => {
      await reloadIntoOffer(page);

      const newer = await pressReplacedOffer(page, press(page));

      expect(await stored(page)).toEqual(newer);
    });
  }
});

if (process.env.PH_RECOVERY_CONTRACT === '1') {
  test.describe('recovery reads pixels only for an admitted Recover (not met yet)', () => {
    test('the offer reads none', async ({ page }) => {
      await reloadIntoOffer(page);

      expect(await delivered(page)).toEqual([]);
    });

    test('Dismiss reads none', async ({ page }) => {
      await reloadIntoOffer(page);
      const before = (await delivered(page)).length;

      await dismissButton(page).click();
      await expect(banner(page)).toBeHidden();
      await expect.poll(() => stored(page)).toBeNull();

      expect((await delivered(page)).slice(before)).toEqual([]);
    });

    for (const [name, press] of [
      ['Dismiss', dismissButton],
      ['Recover', recoverButton],
    ] as const) {
      test(`a ${name} refused because the copy was replaced reads none`, async ({ page }) => {
        await reloadIntoOffer(page);
        const before = (await delivered(page)).length;

        await pressReplacedOffer(page, press(page));

        expect((await delivered(page)).slice(before)).toEqual([]);
      });
    }

    test('an admitted Recover reads the offered copy once, and only after the click', async ({ page }) => {
      const copy = await reloadIntoOffer(page);
      expect(await delivered(page)).toEqual([]);

      await recoverButton(page).click();
      await expect(banner(page)).toBeHidden();
      await expect.poll(() => inkOf(page)).not.toBeNull();

      expect(await delivered(page)).toEqual([copy.byteLength]);
    });
  });
}
