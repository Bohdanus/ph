import { expect, test, type Page } from './fixtures/extended-test';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup.ts';
import { getWorkspaceCanvas, loadImageData } from './helpers/canvas-helpers';
import { sampleDocumentPoint } from './helpers/document-sampling';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-153 task 3: one filter, Invert, end to end through `Filter ▸ Filter Gallery`.
 *
 * Two halves. The first drives the real WebGL2 runner inside this Chrome, so the shaders are
 * compiled and linked by a real driver, and compares its bytes with the CPU reference on
 * non-square rasters that carry transparent and partly transparent pixels. The second drives the
 * user path: add once, preview, Cancel, Apply, undo, redo (which re-runs the processor from its
 * stored args), and reopen through autosave recovery.
 *
 * History is counted as rows of the History panel, so "Apply records exactly one state" and
 * "Cancel records none" are asserted as numbers, not inferred from pixels. The autosave record's
 * `historyIndex`, read from IndexedDB with the database and key the app uses (as
 * `autosave-recovery.spec.ts` does), gates the reload: autosave runs at most every 10 s.
 */
const MOD = 'Control';
const SAMPLE_X = 400;
const SAMPLE_Y = 300;

async function expectDocumentLevel(page: Page, level: number, message: string) {
  await expect
    .poll(
      async () => {
        const colour = await sampleDocumentPoint(page, SAMPLE_X, SAMPLE_Y);
        return colour ? [colour.red, colour.green, colour.blue] : null;
      },
      { message }
    )
    .toEqual([level, level, level]);
}

/** The workspace canvas backing bytes, used to compare preview, Apply and redo exactly. */
async function readWorkspaceRaster(page: Page) {
  const dataUrl = await getWorkspaceCanvas(page).evaluate((node) => (node as HTMLCanvasElement).toDataURL('image/png'));
  const match = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('The workspace canvas did not return a base64 PNG');
  return loadImageData(Buffer.from(match[1]!, 'base64'));
}

const sameRaster = (
  a: Awaited<ReturnType<typeof readWorkspaceRaster>>,
  b: Awaited<ReturnType<typeof readWorkspaceRaster>>
) => a.width === b.width && a.height === b.height && Buffer.compare(Buffer.from(a.data), Buffer.from(b.data)) === 0;

async function expectWorkspaceRaster(
  page: Page,
  expected: Awaited<ReturnType<typeof readWorkspaceRaster>>,
  message: string
) {
  await expect.poll(async () => sameRaster(await readWorkspaceRaster(page), expected), { message }).toBe(true);
}

async function storedHistoryIndex(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const record = await new Promise<{ metadata: { historyIndex: number } } | null>((resolve, reject) => {
        const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => reject(request.error);
      });
      return record?.metadata.historyIndex ?? -1;
    } finally {
      db.close();
    }
  });
}

/** The autosave record's `savedAt`, or -1 when nothing is stored. Changes on every autosave write. */
async function storedSavedAt(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const record = await new Promise<{ metadata: { savedAt: number } } | null>((resolve, reject) => {
        const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => reject(request.error);
      });
      return record?.metadata.savedAt ?? -1;
    } finally {
      db.close();
    }
  });
}

/** The History panel's rows, newest first. */
const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });

/**
 * The History row count once it has stopped changing. Ctrl+J records its states over more than
 * one render (a `new layer` and then a `selection`), so a single read can land between them.
 */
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

/** The backend the app's own filter module used last, read from the same module instance Vite serves. */
async function lastFilterBackend(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const url = '/src/tools/filter.ts';
    const module = (await import(/* @vite-ignore */ url)) as { getLastFilterBackend(): string | null };
    return module.getLastFilterBackend();
  });
}

async function openFilterGallery(page: Page) {
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-filter-gallery-button').click();
  await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
}

test.describe('Filter Gallery: Invert end to end', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  test('the WebGL2 runner compiles, links and matches the CPU reference byte for byte', async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();

    const result = await page.evaluate(async () => {
      const runnerUrl = '/src/filters/webgl2-filter-runner.ts';
      const stackUrl = '/src/filters/filter-stack.ts';
      const runnerModule = (await import(
        /* @vite-ignore */ runnerUrl
      )) as typeof import('../src/filters/webgl2-filter-runner.ts');
      const stackModule = (await import(
        /* @vite-ignore */ stackUrl
      )) as typeof import('../src/filters/filter-stack.ts');
      const runner = runnerModule.getWebGL2FilterRunner();
      if (!runner) return { available: false as const };

      // A deterministic generator, so a failure reproduces.
      let seed = 0x9e3779b9;
      const next = () => {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return (seed >>> 0) & 0xff;
      };
      const cases: Array<{ name: string; mismatches: number; changed: number; alphaKept: boolean }> = [];
      const one = { version: 1 as const, filters: [{ id: 'a', type: 'adjustment.invert' as const, enabled: true }] };
      const two = {
        version: 1 as const,
        filters: [
          { id: 'a', type: 'adjustment.invert' as const, enabled: true },
          { id: 'b', type: 'adjustment.invert' as const, enabled: true },
        ],
      };
      for (const [width, height] of [
        [64, 32],
        [3, 2],
        [1, 7],
      ]) {
        const pixels = new Uint8ClampedArray(width * height * 4);
        for (let i = 0; i < pixels.length; i++) pixels[i] = next();
        // Fully transparent and fully opaque pixels on top of the random partial alphas.
        pixels[3] = 0;
        if (pixels.length > 8) pixels[7] = 255;
        const mask = new Uint8Array(width * height);
        for (let i = 0; i < mask.length; i++) mask[i] = next();
        mask[0] = 0;
        mask[mask.length - 1] = 255;

        for (const [label, stack, selection] of [
          ['invert', one, null],
          ['invert masked', one, mask],
          ['invert twice', two, null],
          ['invert twice masked', two, mask],
        ] as const) {
          const gpu = runner.run(pixels, width, height, stack, selection);
          const cpu = new Uint8ClampedArray(pixels);
          stackModule.applyFilterStackCpu(cpu, stack, selection);
          let mismatches = 0;
          let changed = 0;
          let alphaKept = true;
          for (let i = 0; i < cpu.length; i++) {
            if (gpu[i] !== cpu[i]) mismatches++;
            if (gpu[i] !== pixels[i]) changed++;
            if (i % 4 === 3 && gpu[i] !== pixels[i]) alphaKept = false;
          }
          cases.push({ name: `${width}x${height} ${label}`, mismatches, changed, alphaKept });
        }
      }
      return { available: true as const, cases };
    });

    expect(result.available, 'this Chrome exposes WebGL2 to OffscreenCanvas').toBe(true);
    if (!result.available) return;
    for (const entry of result.cases) {
      expect(entry.mismatches, `${entry.name}: GPU bytes equal the CPU reference`).toBe(0);
      expect(entry.alphaKept, `${entry.name}: alpha is untouched`).toBe(true);
      // A pass-through (the proposal's failure mode on a shader error) would change nothing.
      if (!entry.name.includes('twice')) expect(entry.changed, `${entry.name}: the shader ran`).toBeGreaterThan(0);
    }
  });

  test('add once, preview, Cancel, Apply as one history state, undo, redo and reopen', async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();

    // The white backing is copied to an ordinary layer, so this flow covers a non-Background layer;
    // `raster-command-refusals.spec.ts` covers filtering the Background in place.
    await page.keyboard.press('m');
    await page.keyboard.press(`${MOD}+a`);
    await waitForCommittedAnts(page, 'Ctrl+A selects the whole 800x600 document');
    await page.keyboard.press(`${MOD}+j`);
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    await expectDocumentLevel(page, 255, 'the copied layer is white');
    await openFilterGallery(page);
    // Counted after the gallery opens: leaving the Marquee records a `Selection` state, which
    // Image ▸ Adjustments ▸ Curves does identically on main, so it is not the filter's state.
    const before = await settledHistoryCount(page);
    expect(before, 'the history holds the copy').toBeGreaterThan(0);

    // Filters the Gallery cannot stack yet are listed but cannot be used, and name the Filter menu
    // command that applies them (the catalog is derived from the registry, PEWORK-1030).
    const blur = page.getByTestId('filter-gallery-add-blur.gaussian');
    await expect(blur).toBeDisabled();
    await expect(blur).toHaveAttribute('title', /^Use Filter ▸ Blur ▸ Gaussian Blur… instead/);

    // Add once: one entry, and the canvas previews the result.
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(1);
    await expectDocumentLevel(page, 0, 'the preview shows the inverted layer');
    expect(await lastFilterBackend(page), 'the preview ran on the GPU').toBe('webgl2');

    // Hiding the only filter previews the original.
    await page.getByRole('checkbox', { name: 'Show Invert' }).uncheck();
    await expectDocumentLevel(page, 255, 'a hidden filter is not previewed');
    await page.getByRole('checkbox', { name: 'Show Invert' }).check();
    await expectDocumentLevel(page, 0, 'showing it again previews it again');

    // Cancel: the original pixels, an empty stack, and no history state.
    await page.getByTestId('filter-gallery-cancel').click();
    await expectDocumentLevel(page, 255, 'Cancel restores the original pixels');
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
    await expect(historyRows(page), 'Cancel records no history state').toHaveCount(before);

    // Apply: exactly one history state.
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expectDocumentLevel(page, 0, 'the preview is back');
    const previewRaster = await readWorkspaceRaster(page);
    await page.getByTestId('filter-gallery-apply').click();
    await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0);
    await expectDocumentLevel(page, 0, 'Apply commits the inverted pixels');
    await expectWorkspaceRaster(page, previewRaster, 'Apply commits byte-identical preview pixels');
    const appliedRaster = await readWorkspaceRaster(page);
    await expect(historyRows(page), 'Apply records exactly one history state').toHaveCount(before + 1);
    await expect(historyRows(page).first(), 'and that state is the filter').toContainText('filter');

    await getUndoButton(page).click();
    await expectDocumentLevel(page, 255, 'one undo removes the whole Apply');
    await getRedoButton(page).click();
    await expectDocumentLevel(page, 0, 'redo replays the stored filter args');
    await expectWorkspaceRaster(page, appliedRaster, 'redo restores byte-identical committed pixels');
    await expect(historyRows(page), 'undo and redo add no states').toHaveCount(before + 1);
    // The newest state, the filter, is at history index `before` (the boot document is index 0).
    await expect
      .poll(() => storedHistoryIndex(page), { message: 'the filtered state is autosaved', timeout: 25_000 })
      .toBe(before);

    // Reopen through autosave recovery.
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
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    await expectDocumentLevel(page, 0, 'the reopened document keeps the inverted layer');
    // Recovery opens the stored document as a new history (one `open document` state), as it does
    // for every tool on main, so the reopened pixels come from the stored document, not a replay.
    await expect(historyRows(page), 'recovery starts a new history').toHaveCount(1);
  });

  test('a cancelled gallery draft never survives autosave recovery', async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await page.keyboard.press('m');
    await page.keyboard.press(`${MOD}+a`);
    await waitForCommittedAnts(page, 'Ctrl+A selects the whole 800x600 document');
    await page.keyboard.press(`${MOD}+j`);
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    await openFilterGallery(page);
    // The copy is autosaved first, so the stored record is a dirty document the draft can overwrite.
    await expect
      .poll(() => storedSavedAt(page), { message: 'the copy is autosaved', timeout: 30_000 })
      .toBeGreaterThan(0);
    const beforeDraft = await storedSavedAt(page);

    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expectDocumentLevel(page, 0, 'the draft previews the inverted layer');
    // Give autosave every chance to snapshot the draft (it runs at most every 10 s).
    await page.waitForTimeout(14_000);
    const draftWasStored = (await storedSavedAt(page)) > beforeDraft;

    await page.getByTestId('filter-gallery-cancel').click();
    await expectDocumentLevel(page, 255, 'Cancel restores the original pixels');
    await page.waitForTimeout(14_000);
    test.info().annotations.push({ type: 'draft-autosaved-while-open', description: String(draftWasStored) });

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
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    await expectDocumentLevel(page, 255, 'the recovered document holds the original pixels, not the cancelled draft');
  });

  // PEWORK-1027 GPU-only: rewrite as a refusal on local hardware (docs/briefs/flt-gpu-only.md, e2e TODO).
  test.fixme('without WebGL2 the preview and Apply run on the CPU and give the same pixels', async ({ page }) => {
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
    await page.keyboard.press('m');
    await page.keyboard.press(`${MOD}+a`);
    await waitForCommittedAnts(page, 'Ctrl+A selects the whole 800x600 document');
    await page.keyboard.press(`${MOD}+j`);
    await expect(page.getByTestId('layer-row')).toHaveCount(2);
    await openFilterGallery(page);

    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expectDocumentLevel(page, 0, 'the CPU preview shows the inverted layer');
    expect(await lastFilterBackend(page), 'the preview ran on the CPU').toBe('cpu');
    await page.getByTestId('filter-gallery-apply').click();
    await expectDocumentLevel(page, 0, 'Apply commits the same inverted pixels');
    expect(await lastFilterBackend(page)).toBe('cpu');
  });
});
