import path from 'node:path';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup.ts';
import {
  documentToCanvasOffset,
  drawLine,
  getWorkspaceCanvas,
  readWorkspaceDocumentSize,
} from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getRedoButton, getUndoButton, newestOf } from './helpers/history-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-245 (FLT-06): `Filter ▸ Blur ▸ Gaussian Blur…` end to end on an opened JPEG.
 *
 * The document is read whole from the workspace canvas, which holds it at its own size when the
 * backing scale is 1 (this project's Chrome), so "exact" is every byte of the 960x640 document,
 * compared as a digest. The expected result is computed in the page by `gaussianBlurRgba8`, the CPU
 * reference, from the document's own pixels: the preview and the commit run on the GPU, so each
 * comparison is also GPU = CPU on a real photograph. History is counted as History panel rows, and
 * the autosave record is read from IndexedDB with the app's database and key.
 */
const MOD = 'Control';
const FIXTURE = 'fixtures/landscape-photo.jpg';
const SIZE = { width: 960, height: 640 };

type Raster = { width: number; height: number; digest: string };

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });

async function settledHistoryCount(page: Page): Promise<number> {
  let previous = -1;
  await expect
    .poll(
      async () => {
        const current = await historyRows(page).count();
        const stable = current === previous;
        previous = current;
        return stable;
      },
      { message: 'the History panel settles', intervals: [750], timeout: 15_000 }
    )
    .toBe(true);
  return previous;
}

async function openFixture(page: Page, testInfo: TestInfo) {
  const fileChooserPromise = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles(path.join(testInfo.config.rootDir, FIXTURE));
  await expect.poll(() => readWorkspaceDocumentSize(page, 'fixture open')).toEqual(SIZE);
  await expect(page.getByTestId('layer-row')).toHaveCount(1);
}

/**
 * The document's composited pixels, whole, as a digest, and optionally the Gaussian Blur of them
 * at `radius` by the CPU reference, as a digest too, and per-pixel equality with stored pixels.
 */
async function readDocument(page: Page): Promise<Raster> {
  return getWorkspaceCanvas(page).evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    if (canvas.hasAttribute('data-hidpi-ratio')) {
      throw new Error(`the workspace canvas is at ${canvas.getAttribute('data-hidpi-ratio')}x; exact reads need 1x`);
    }
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    let hash = 0x811c9dc5;
    for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data[i]!, 0x01000193) >>> 0;
    return { width: canvas.width, height: canvas.height, digest: hash.toString(16).padStart(8, '0') };
  });
}

/** Keeps the document's current pixels in the page, under `name`, for later comparison. */
async function keepDocument(page: Page, name: string): Promise<void> {
  await getWorkspaceCanvas(page).evaluate((node, key) => {
    const canvas = node as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const store = ((window as unknown as { __gaussianKept?: Record<string, unknown> }).__gaussianKept ??= {});
    store[key] = { width: canvas.width, height: canvas.height, data };
  }, name);
}

/** The CPU reference's Gaussian Blur of the kept pixels `name`, as a digest. */
async function referenceDigest(page: Page, name: string, radius: number): Promise<string> {
  return page.evaluate(
    async ({ key, r }) => {
      const url = '/src/filters/gaussian.ts';
      const { gaussianBlurRgba8 } = (await import(
        /* @vite-ignore */ url
      )) as typeof import('../src/filters/gaussian.ts');
      const kept = (
        window as unknown as {
          __gaussianKept: Record<string, { width: number; height: number; data: Uint8ClampedArray }>;
        }
      ).__gaussianKept[key]!;
      const out = gaussianBlurRgba8(kept.data, kept.width, kept.height, r);
      let hash = 0x811c9dc5;
      for (let i = 0; i < out.length; i++) hash = Math.imul(hash ^ out[i]!, 0x01000193) >>> 0;
      return hash.toString(16).padStart(8, '0');
    },
    { key: name, r: radius }
  );
}

/**
 * Compares the document now, pixel by pixel, with the kept `original` outside `rect` and with its
 * CPU Gaussian Blur inside, each shrunk or grown by `margin` so a selection edge a pixel off where
 * the drag landed is not tested. Returns the counts of pixels checked and of mismatches.
 */
async function compareSelection(
  page: Page,
  rect: { x: number; y: number; width: number; height: number },
  radius: number,
  margin: number
) {
  return page.evaluate(
    async ({ area, r, edge }) => {
      const url = '/src/filters/gaussian.ts';
      const { gaussianBlurRgba8 } = (await import(
        /* @vite-ignore */ url
      )) as typeof import('../src/filters/gaussian.ts');
      const kept = (
        window as unknown as {
          __gaussianKept: Record<string, { width: number; height: number; data: Uint8ClampedArray }>;
        }
      ).__gaussianKept.original!;
      const blurred = gaussianBlurRgba8(kept.data, kept.width, kept.height, r);
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]') ?? null;
      if (!canvas) throw new Error('no workspace canvas');
      const now = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
      const result = { inside: 0, insideMismatch: 0, outside: 0, outsideMismatch: 0, changed: 0 };
      for (let y = 0; y < kept.height; y++) {
        for (let x = 0; x < kept.width; x++) {
          const i = (y * kept.width + x) * 4;
          const same = (from: ArrayLike<number>) =>
            now[i] === from[i] &&
            now[i + 1] === from[i + 1] &&
            now[i + 2] === from[i + 2] &&
            now[i + 3] === from[i + 3];
          if (!same(kept.data)) result.changed++;
          const inside =
            x >= area.x + edge &&
            x < area.x + area.width - edge &&
            y >= area.y + edge &&
            y < area.y + area.height - edge;
          const outside =
            x < area.x - edge ||
            x >= area.x + area.width + edge ||
            y < area.y - edge ||
            y >= area.y + area.height + edge;
          if (inside) {
            result.inside++;
            if (!same(blurred)) result.insideMismatch++;
          } else if (outside) {
            result.outside++;
            if (!same(kept.data)) result.outsideMismatch++;
          }
        }
      }
      return result;
    },
    { area: rect, r: radius, edge: margin }
  );
}

async function lastFilterBackend(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const url = '/src/tools/filter.ts';
    const module = (await import(/* @vite-ignore */ url)) as { getLastFilterBackend(): string | null };
    return module.getLastFilterBackend();
  });
}

async function storedRecord(page: Page): Promise<{ historyIndex: number; savedAt: number }> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const record = await new Promise<{ metadata: { historyIndex: number; savedAt: number } } | null>(
        (resolve, reject) => {
          const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
          request.onsuccess = () => resolve(request.result ?? null);
          request.onerror = () => reject(request.error);
        }
      );
      return { historyIndex: record?.metadata.historyIndex ?? -1, savedAt: record?.metadata.savedAt ?? -1 };
    } finally {
      db.close();
    }
  });
}

async function reloadAndRecover(page: Page, layers: number) {
  await page.addInitScript((key) => {
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Opaque origins have no session storage.
    }
  }, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
  const accept = (dialog: { type(): string; accept(): Promise<void> }) => {
    if (dialog.type() === 'beforeunload') void dialog.accept();
  };
  page.on('dialog', accept);
  try {
    await page.reload();
  } finally {
    page.off('dialog', accept);
  }
  await expect(page.getByTestId('autosave-recovery-banner')).toBeVisible();
  await page.getByTestId('autosave-recovery-recover-button').click();
  await expect(page.getByTestId('layer-row')).toHaveCount(layers);
  await expect
    .poll(() => readWorkspaceDocumentSize(page, 'recovery').catch(() => null), { message: 'the document reopens' })
    .toEqual(SIZE);
}

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Gaussian Blur' });
const radiusField = (page: Page) => page.getByTestId('filter-dialog-param-radius-input');

async function openGaussianBlur(page: Page) {
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-blur-button').click();
  const item = page.getByTestId('filter-menu-gaussian-blur-button');
  await expect(item).toHaveText('Gaussian Blur…');
  await item.click();
  await expect(dialog(page)).toBeVisible();
  await expect(radiusField(page)).toBeFocused();
}

async function setRadius(page: Page, radius: string) {
  await radiusField(page).fill(radius);
  await expect(page.getByTestId('filter-dialog-param-radius-slider')).toHaveAttribute(
    'aria-valuetext',
    `${Number(radius).toFixed(1)} pixels`
  );
}

async function expectDocument(page: Page, digest: string, message: string) {
  await expect.poll(async () => (await readDocument(page)).digest, { message }).toBe(digest);
}

test.describe('Filter ▸ Blur ▸ Gaussian Blur… on an opened photograph', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 3 });

  test('preview, Cancel, OK as one state, undo, redo and reopen are exact on the Background', async ({
    page,
  }, testInfo) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openFixture(page, testInfo);

    const original = await readDocument(page);
    expect(original).toMatchObject(SIZE);
    await keepDocument(page, 'original');
    const before = await settledHistoryCount(page);

    // Open: the remembered or default radius, 1.0, previews at once.
    await openGaussianBlur(page);
    await expect(radiusField(page)).toHaveValue('1.0');
    await expect(page.getByRole('checkbox', { name: 'Preview' })).toBeChecked();
    await expectDocument(page, await referenceDigest(page, 'original', 1), 'the preview is the blur at 1.0');
    expect(await lastFilterBackend(page), 'the preview ran on the GPU').toBe('webgl2');

    // The latest value wins.
    await setRadius(page, '2');
    await setRadius(page, '6.5');
    const blurred = await referenceDigest(page, 'original', 6.5);
    await expectDocument(page, blurred, 'the preview follows the latest radius');
    expect(blurred).not.toBe(original.digest);

    // Preview off shows the document itself; on, the blur again.
    await page.getByRole('checkbox', { name: 'Preview' }).uncheck();
    await expectDocument(page, original.digest, 'Preview off shows the original');
    await page.getByRole('checkbox', { name: 'Preview' }).check();
    await expectDocument(page, blurred, 'Preview on shows the blur again');

    // Escape is Cancel: the original pixels exactly, and no state.
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toBeHidden();
    await expectDocument(page, original.digest, 'Cancel restores the original exactly');
    await expect(historyRows(page), 'Cancel records no state').toHaveCount(before);

    // A Cancel is not remembered; Enter is OK, and records exactly one state, named for the filter.
    await openGaussianBlur(page);
    await expect(radiusField(page)).toHaveValue('1.0');
    await setRadius(page, '6.5');
    await expectDocument(page, blurred, 'the preview is back');
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeHidden();
    await expectDocument(page, blurred, 'OK commits what the preview showed, the CPU reference’s bytes');
    await expect(historyRows(page), 'OK records exactly one state').toHaveCount(before + 1);
    await expect(newestOf(historyRows(page))).toContainText('Gaussian Blur');
    expect(await lastFilterBackend(page), 'the commit ran on the GPU').toBe('webgl2');

    await getUndoButton(page).click();
    await expectDocument(page, original.digest, 'undo is exact');
    await getRedoButton(page).click();
    await expectDocument(page, blurred, 'redo replays the stored args exactly');
    await expect(historyRows(page), 'undo and redo add no state').toHaveCount(before + 1);

    // OK is remembered for the session; identity values record nothing.
    await openGaussianBlur(page);
    await expect(radiusField(page)).toHaveValue('6.5');
    await setRadius(page, '0.1');
    await expectDocument(page, blurred, 'radius 0.1 shows the layer as it is');
    await page.getByTestId('filter-dialog-ok').click();
    await expect(dialog(page)).toBeHidden();
    await expect(historyRows(page), 'an identity OK records nothing').toHaveCount(before + 1);

    // Reopen through autosave recovery: the committed bytes exactly.
    await expect
      .poll(async () => (await storedRecord(page)).historyIndex, {
        message: 'the blurred state is autosaved',
        timeout: 25_000,
      })
      .toBe(before);
    await reloadAndRecover(page, 1);
    await expectDocument(page, blurred, 'the reopened document is the committed blur exactly');
  });

  test('invalid drafts cannot submit by Enter or pointer, and a valid retry commits its displayed value', async ({
    page,
  }, testInfo) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openFixture(page, testInfo);
    await keepDocument(page, 'original');
    const before = await settledHistoryCount(page);

    await openGaussianBlur(page);
    await setRadius(page, '6.5');
    const previewAtSixPointFive = await referenceDigest(page, 'original', 6.5);
    await expectDocument(page, previewAtSixPointFive, 'a valid value previews before invalid text is entered');

    await radiusField(page).fill('abc');
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeVisible();
    await expect(radiusField(page)).toHaveValue('abc');
    await expect(radiusField(page)).toHaveAttribute('aria-invalid', 'true');
    await expectDocument(page, previewAtSixPointFive, 'invalid text does not replace the last valid preview');
    await expect(historyRows(page)).toHaveCount(before);

    // Pointer OK blurs the field before submit; the invalid draft must still block the command.
    await page.getByTestId('filter-dialog-ok').click();
    await expect(dialog(page)).toBeVisible();
    await expect(radiusField(page)).toHaveValue('abc');
    await expect(radiusField(page)).toHaveAttribute('aria-invalid', 'true');
    await expectDocument(page, previewAtSixPointFive, 'pointer OK also leaves the last valid preview intact');
    await expect(historyRows(page)).toHaveCount(before);

    await setRadius(page, '6.6');
    const previewAtSixPointSix = await referenceDigest(page, 'original', 6.6);
    await expectDocument(page, previewAtSixPointSix, 'a corrected value replaces the preview');
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toBeHidden();
    await expectDocument(page, previewAtSixPointSix, 'Enter commits the actual valid processor value');
    await expect(historyRows(page), 'the corrected value records exactly one state').toHaveCount(before + 1);
    await expect(newestOf(historyRows(page))).toContainText('Gaussian Blur');
    expect(await lastFilterBackend(page), 'the commit ran on the GPU').toBe('webgl2');
  });

  test('on a normal layer, an autosave while the preview shows stores the layer without it', async ({
    page,
  }, testInfo) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openFixture(page, testInfo);
    await keepDocument(page, 'original');
    const original = await readDocument(page);

    // A full copy of the Background: a normal, opaque layer over it, and autosaved.
    const savedAtOpen = (await storedRecord(page)).savedAt;
    await page.keyboard.press('m');
    await page.keyboard.press(`${MOD}+a`);
    await waitForCommittedAnts(page, 'Ctrl+A selects the whole document');
    await page.keyboard.press(`${MOD}+j`);
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    await expect
      .poll(async () => (await storedRecord(page)).savedAt, { message: 'the copy is autosaved', timeout: 30_000 })
      .toBeGreaterThan(savedAtOpen);

    // One more change, hiding the Background under the opaque copy (the composite is unchanged), so
    // the next autosave is due 10 s after the last one: while the dialog below is open.
    await page.getByTestId('layer-row').last().getByRole('button', { name: 'Hide layer' }).click();
    await expectDocument(page, original.digest, 'the copy covers the hidden Background');

    await openGaussianBlur(page);
    await setRadius(page, '3.7');
    const blurred = await referenceDigest(page, 'original', 3.7);
    await expectDocument(page, blurred, 'the preview blurs the copy');
    const previewShownAt = await page.evaluate(() => Date.now());
    await expect
      .poll(async () => (await storedRecord(page)).savedAt, {
        message: 'an autosave runs while the preview shows',
        timeout: 30_000,
      })
      .toBeGreaterThan(previewShownAt);
    await expect(dialog(page), 'the autosave did not end the dialog').toBeVisible();
    await expectDocument(page, blurred, 'nor its preview');

    // Reopen without closing the dialog: the stored copy is the original pixels.
    await reloadAndRecover(page, 2);
    await expectDocument(page, original.digest, 'the preview was not autosaved');

    // And on the recovered copy, OK commits one state.
    await page.getByTestId('layer-row').first().getByTestId('layer-row-content').click();
    const before = await settledHistoryCount(page);
    await openGaussianBlur(page);
    await setRadius(page, '3.7');
    await page.getByTestId('filter-dialog-ok').click();
    await expect(dialog(page)).toBeHidden();
    await expectDocument(page, blurred, 'OK on a normal layer');
    await expect(historyRows(page)).toHaveCount(before + 1);
  });

  test('with a selection, the blur replaces only the selected pixels', async ({ page }, testInfo) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openFixture(page, testInfo);
    await keepDocument(page, 'original');
    const original = await readDocument(page);

    const rect = { x: 240, y: 160, width: 480, height: 320 };
    await page.keyboard.press('m');
    const box = (await getWorkspaceCanvas(page).boundingBox())!;
    const start = documentToCanvasOffset(box, rect.x, rect.y, SIZE);
    const end = documentToCanvasOffset(box, rect.x + rect.width, rect.y + rect.height, SIZE);
    await drawLine(page, box, start.x, start.y, end.x, end.y, { steps: 12 });
    await waitForCommittedAnts(page, 'the marquee selects the middle of the photograph');
    const before = await settledHistoryCount(page);

    await openGaussianBlur(page);
    await setRadius(page, '5');
    await page.getByTestId('filter-dialog-ok').click();
    await expect(dialog(page)).toBeHidden();
    await expect(historyRows(page)).toHaveCount(before + 1);

    // A screen pixel is more than a document pixel at this fit, so the drag lands within a few
    // pixels of the rectangle asked for: the band of 4 px either side of its edges is not tested.
    await expect
      .poll(async () => (await compareSelection(page, rect, 5, 4)).insideMismatch, {
        message: 'inside the selection: the whole-layer blur, exactly',
      })
      .toBe(0);
    const comparison = await compareSelection(page, rect, 5, 4);
    expect(comparison.outsideMismatch, 'outside the selection: the original, exactly').toBe(0);
    expect(comparison.inside).toBeGreaterThan(100_000);
    expect(comparison.outside).toBeGreaterThan(300_000);
    expect(comparison.changed).toBeGreaterThan(0);

    await getUndoButton(page).click();
    await expectDocument(page, original.digest, 'undo is exact');
  });

  // PEWORK-1035: GPU-only (PEWORK-1027). Opening the Filter menu on a document with an image probes
  // the GPU once; with no WebGL2 the lifecycle blocks, so Gaussian Blur is disabled with its reason
  // before its dialog can open. Observed on Chrome with the same `getContext` stub.
  test('without WebGL2 the menu disables Gaussian Blur with its reason, nothing freezes and nothing is recorded (PEMSG-880)', async ({
    page,
  }, testInfo) => {
    await page.addInitScript(() => {
      const original = OffscreenCanvas.prototype.getContext as (
        this: OffscreenCanvas,
        type: string,
        ...rest: unknown[]
      ) => unknown;
      OffscreenCanvas.prototype.getContext = function (this: OffscreenCanvas, type: string, ...rest: unknown[]) {
        return type === 'webgl2' ? null : original.call(this, type, ...rest);
      } as typeof OffscreenCanvas.prototype.getContext;
    });
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openFixture(page, testInfo);
    const original = await readDocument(page);
    const before = await settledHistoryCount(page);

    // Opening the Filter menu probes the GPU (no WebGL2: blocked). The page answers at once: two
    // frames from the click that opens it, probe included.
    const frameMs = await page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const start = performance.now();
          document.querySelector<HTMLButtonElement>('[data-testid="header-filter-menu-button"]')!.click();
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)));
        })
    );
    expect(frameMs, 'two frames from opening the Filter menu').toBeLessThan(500);
    await page.getByTestId('filter-menu-blur-button').click();
    const reason =
      'Gaussian Blur needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.';
    const item = page.getByTestId('filter-menu-gaussian-blur-button');
    await expect(item).toHaveText('Gaussian Blur…');
    await expect(item).toBeDisabled();
    await expect(item).toHaveAttribute('title', reason);
    await expect(item).toHaveAttribute('aria-describedby', 'filter-menu-gaussian-blur-reason');
    await expect(page.getByTestId('filter-menu-gaussian-blur-reason')).toHaveText(reason);
    // Surface Blur, in the same submenu, has no GPU form (a sliced CPU filter): it stays offered.
    await expect(page.getByTestId('filter-menu-surface-blur-button')).toBeEnabled();

    // The disabled item opens nothing. Escape closes the menu: once it is gone a render after the click
    // has happened, so the dialog's absence below is read after any effect the click could have had.
    await item.click({ force: true });
    await page.keyboard.press('Escape');
    await expect(item).toBeHidden();
    await expect(dialog(page)).toBeHidden();
    expect(await lastFilterBackend(page), 'the filter processor never ran, on the GPU or the CPU').toBeNull();
    await expectDocument(page, original.digest, 'the document is untouched');
    await expect(historyRows(page)).toHaveCount(before);
  });

  test('the menu item names its reason on a locked layer', async ({ page }, testInfo) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openFixture(page, testInfo);
    await page.keyboard.press('m');
    await page.keyboard.press(`${MOD}+a`);
    await waitForCommittedAnts(page, 'Ctrl+A selects the whole document');
    await page.keyboard.press(`${MOD}+j`);
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    // The Layers panel's lock for the active layer, the copy: the only enabled `Lock …` control.
    await page.locator('button[aria-label^="Lock "]:not([disabled])').first().click();
    await expect(page.locator('button[aria-label^="Unlock "]').first()).toHaveAttribute('aria-pressed', 'true');

    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-blur-button').click();
    const item = page.getByTestId('filter-menu-gaussian-blur-button');
    await expect(item).toBeDisabled();
    await expect(page.getByTestId('filter-menu-gaussian-blur-reason')).toHaveText(
      'Gaussian Blur cannot change a locked layer. Unlock it in the Layers panel first.'
    );
  });
});
