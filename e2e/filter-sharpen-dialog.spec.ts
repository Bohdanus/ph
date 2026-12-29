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
 * PEWORK-246 (FLT-07): `Filter ▸ Sharpen ▸ Unsharp Mask…` and `Filter ▸ Other ▸ High Pass…` end to
 * end on an opened JPEG, in the manner of `filter-gaussian-dialog.spec.ts`.
 *
 * The document is read whole from the workspace canvas, which holds it at its own size when the
 * backing scale is 1 (this project's Chrome), so "exact" is every byte of the 960x640 document,
 * compared as a digest. The expected result is computed in the page by `unsharp-mask.ts` over the
 * CPU Gaussian, from the document's own pixels: the preview and the commit blur on the GPU and
 * combine in JavaScript, so each comparison is also GPU = CPU on a real photograph. History is
 * counted as History panel rows, and the autosave record is read from IndexedDB with the app's
 * database and key.
 */
const FIXTURE = 'fixtures/landscape-photo.jpg';
const SIZE = { width: 960, height: 640 };

type Raster = { width: number; height: number; digest: string };

/** What one filter is asked for, in the units its dialog shows. */
type Settings = { amount?: number; radius: number; threshold?: number };

type FilterCase = {
  name: string;
  /** The submenu's and the item's test id slugs. */
  category: string;
  item: string;
  /** The field that has focus when the dialog opens. */
  firstField: string;
  /** What the dialog opens with, as the fields show it. */
  opening: Record<string, string>;
  openingSettings: Settings;
  /** Fields to type, in order, with the value the slider then reads, and the settings they make. */
  edits: { key: string; text: string; valuetext: string }[];
  settings: Settings;
  /** A radius at which the filter still changes pixels, or does not (the Gaussian's identity). */
  identityChangesNothing: boolean;
};

const FILTERS: FilterCase[] = [
  {
    name: 'Unsharp Mask',
    category: 'sharpen',
    item: 'unsharp-mask',
    firstField: 'amount',
    opening: { amount: '100', radius: '1.0', threshold: '0' },
    openingSettings: { amount: 100, radius: 1, threshold: 0 },
    edits: [
      { key: 'amount', text: '300', valuetext: '300 %' },
      { key: 'radius', text: '2.5', valuetext: '2.5 pixels' },
      { key: 'threshold', text: '4', valuetext: '4' },
    ],
    settings: { amount: 300, radius: 2.5, threshold: 4 },
    identityChangesNothing: true,
  },
  {
    name: 'High Pass',
    category: 'other',
    item: 'high-pass',
    firstField: 'radius',
    opening: { radius: '1.0' },
    openingSettings: { radius: 1 },
    edits: [{ key: 'radius', text: '3.7', valuetext: '3.7 pixels' }],
    settings: { radius: 3.7 },
    identityChangesNothing: false,
  },
];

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

/** The document's composited pixels, whole, as a digest. */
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
    const store = ((window as unknown as { __sharpenKept?: Record<string, unknown> }).__sharpenKept ??= {});
    store[key] = { width: canvas.width, height: canvas.height, data };
  }, name);
}

/** The CPU reference's result for the kept pixels `name` under `filter` and `settings`, as a digest. */
async function referenceDigest(page: Page, name: string, filter: FilterCase, settings: Settings): Promise<string> {
  return page.evaluate(
    async ({ key, type, values }) => {
      const url = '/src/filters/unsharp-mask.ts';
      const module = (await import(/* @vite-ignore */ url)) as typeof import('../src/filters/unsharp-mask.ts');
      const kept = (
        window as unknown as {
          __sharpenKept: Record<string, { width: number; height: number; data: Uint8ClampedArray }>;
        }
      ).__sharpenKept[key]!;
      const out =
        type === 'Unsharp Mask'
          ? module.unsharpMask(kept, values.amount!, values.radius, values.threshold!).data
          : module.highPass(kept, values.radius).data;
      let hash = 0x811c9dc5;
      for (let i = 0; i < out.length; i++) hash = Math.imul(hash ^ out[i]!, 0x01000193) >>> 0;
      return hash.toString(16).padStart(8, '0');
    },
    { key: name, type: filter.name, values: settings }
  );
}

/**
 * Compares the document now, pixel by pixel, with the kept `original` outside `rect` and with the
 * CPU result inside, each shrunk or grown by `margin` so a selection edge a pixel off where the drag
 * landed is not tested. Returns the counts of pixels checked and of mismatches.
 */
async function compareSelection(
  page: Page,
  filter: FilterCase,
  rect: { x: number; y: number; width: number; height: number },
  settings: Settings,
  margin: number
) {
  return page.evaluate(
    async ({ type, area, values, edge }) => {
      const url = '/src/filters/unsharp-mask.ts';
      const module = (await import(/* @vite-ignore */ url)) as typeof import('../src/filters/unsharp-mask.ts');
      const kept = (
        window as unknown as {
          __sharpenKept: Record<string, { width: number; height: number; data: Uint8ClampedArray }>;
        }
      ).__sharpenKept.original!;
      const filtered =
        type === 'Unsharp Mask'
          ? module.unsharpMask(kept, values.amount!, values.radius, values.threshold!).data
          : module.highPass(kept, values.radius).data;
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
            if (!same(filtered)) result.insideMismatch++;
          } else if (outside) {
            result.outside++;
            if (!same(kept.data)) result.outsideMismatch++;
          }
        }
      }
      return result;
    },
    { type: filter.name, area: rect, values: settings, edge: margin }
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

const dialog = (page: Page, filter: FilterCase) => page.getByRole('dialog', { name: filter.name });
const field = (page: Page, key: string) => page.getByTestId(`filter-dialog-param-${key}-input`);

/** Opens the dialog through the Filter menu, as a user does, and checks the menu's names. */
async function openFilter(page: Page, filter: FilterCase) {
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId(`filter-menu-${filter.category}-button`).click();
  const item = page.getByTestId(`filter-menu-${filter.item}-button`);
  await expect(item).toHaveText(`${filter.name}…`);
  await item.click();
  await expect(dialog(page, filter)).toBeVisible();
  await expect(field(page, filter.firstField)).toBeFocused();
}

/** Types `text` into a field and waits until its slider reads `valuetext`: the value has been taken. */
async function setField(page: Page, key: string, text: string, valuetext: string) {
  await field(page, key).fill(text);
  await expect(page.getByTestId(`filter-dialog-param-${key}-slider`)).toHaveAttribute('aria-valuetext', valuetext);
}

async function applyEdits(page: Page, filter: FilterCase) {
  for (const edit of filter.edits) await setField(page, edit.key, edit.text, edit.valuetext);
}

async function expectOpening(page: Page, filter: FilterCase) {
  for (const [key, value] of Object.entries(filter.opening)) {
    await expect(field(page, key), `the ${key} field opens at ${value}`).toHaveValue(value);
  }
}

async function expectDocument(page: Page, digest: string, message: string) {
  await expect.poll(async () => (await readDocument(page)).digest, { message }).toBe(digest);
}

for (const filter of FILTERS) {
  test.describe(`Filter ▸ ${filter.name}… on an opened photograph`, () => {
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

      // Open: the schema's own values preview at once, on the GPU, equal to the CPU reference.
      await openFilter(page, filter);
      await expectOpening(page, filter);
      await expect(page.getByRole('checkbox', { name: 'Preview' })).toBeChecked();
      const opening = await referenceDigest(page, 'original', filter, filter.openingSettings);
      await expectDocument(page, opening, `the preview is ${filter.name} at its opening values`);
      expect(opening, 'the preview changes pixels').not.toBe(original.digest);
      expect(await lastFilterBackend(page), 'the preview ran on the GPU').toBe('webgl2');

      // The latest value wins.
      await applyEdits(page, filter);
      const result = await referenceDigest(page, 'original', filter, filter.settings);
      expect(result).not.toBe(original.digest);
      expect(result).not.toBe(opening);
      await expectDocument(page, result, 'the preview follows the latest values');

      // Preview off shows the document itself; on, the result again.
      await page.getByRole('checkbox', { name: 'Preview' }).uncheck();
      await expectDocument(page, original.digest, 'Preview off shows the original');
      await page.getByRole('checkbox', { name: 'Preview' }).check();
      await expectDocument(page, result, 'Preview on shows the result again');

      // Escape is Cancel: the original pixels exactly, and no state.
      await page.keyboard.press('Escape');
      await expect(dialog(page, filter)).toBeHidden();
      await expectDocument(page, original.digest, 'Cancel restores the original exactly');
      await expect(historyRows(page), 'Cancel records no state').toHaveCount(before);

      // A Cancel is not remembered; Enter is OK, and records exactly one state, named for the filter.
      await openFilter(page, filter);
      await expectOpening(page, filter);
      await applyEdits(page, filter);
      await expectDocument(page, result, 'the preview is back');
      await page.keyboard.press('Enter');
      await expect(dialog(page, filter)).toBeHidden();
      await expectDocument(page, result, 'OK commits what the preview showed, the CPU reference’s bytes');
      await expect(historyRows(page), 'OK records exactly one state').toHaveCount(before + 1);
      await expect(newestOf(historyRows(page))).toContainText(filter.name);
      expect(await lastFilterBackend(page), 'the commit ran on the GPU').toBe('webgl2');

      await getUndoButton(page).click();
      await expectDocument(page, original.digest, 'undo is exact');
      await getRedoButton(page).click();
      await expectDocument(page, result, 'redo replays the stored args exactly');
      await expect(historyRows(page), 'undo and redo add no state').toHaveCount(before + 1);

      // OK is remembered for the session, each field as the dialog shows it (a radius to a tenth).
      await openFilter(page, filter);
      for (const edit of filter.edits) {
        await expect(field(page, edit.key)).toHaveValue(
          edit.key === 'radius' ? Number(edit.text).toFixed(1) : edit.text
        );
      }

      // Radius 0.1 is where the Gaussian is the identity. Unsharp Mask then shows the layer as it
      // is (the committed result) and OK records nothing; High Pass is flat 128 grey there, whatever
      // the layer holds, so it previews that and is never the identity.
      await setField(page, 'radius', '0.1', '0.1 pixels');
      if (filter.identityChangesNothing) {
        await expectDocument(page, result, 'radius 0.1 shows the layer as it is');
        await page.getByTestId('filter-dialog-ok').click();
        await expect(dialog(page, filter)).toBeHidden();
        await expect(historyRows(page), 'an identity OK records nothing').toHaveCount(before + 1);
      } else {
        const grey = await referenceDigest(page, 'original', filter, { radius: 0.1 });
        expect(grey).not.toBe(original.digest);
        await expectDocument(page, grey, 'radius 0.1 is 128 grey, not the layer');
        await page.keyboard.press('Escape');
        await expect(dialog(page, filter)).toBeHidden();
        await expectDocument(page, result, 'Cancel returns to the committed result');
        await expect(historyRows(page)).toHaveCount(before + 1);
      }

      // Reopen through autosave recovery: the committed bytes exactly.
      await expect
        .poll(async () => (await storedRecord(page)).historyIndex, {
          message: 'the result is autosaved',
          timeout: 25_000,
        })
        .toBe(before);
      await reloadAndRecover(page, 1);
      await expectDocument(page, result, `the reopened document is the committed ${filter.name} exactly`);
    });

    test('with a selection, only the selected pixels change', async ({ page }, testInfo) => {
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

      await openFilter(page, filter);
      await applyEdits(page, filter);
      await page.getByTestId('filter-dialog-ok').click();
      await expect(dialog(page, filter)).toBeHidden();
      await expect(historyRows(page)).toHaveCount(before + 1);

      // A screen pixel is more than a document pixel at this fit, so the drag lands within a few
      // pixels of the rectangle asked for: the band of 4 px either side of its edges is not tested.
      await expect
        .poll(async () => (await compareSelection(page, filter, rect, filter.settings, 4)).insideMismatch, {
          message: 'inside the selection: the whole-layer result, exactly',
        })
        .toBe(0);
      const comparison = await compareSelection(page, filter, rect, filter.settings, 4);
      expect(comparison.outsideMismatch, 'outside the selection: the original, exactly').toBe(0);
      expect(comparison.inside).toBeGreaterThan(100_000);
      expect(comparison.outside).toBeGreaterThan(300_000);
      expect(comparison.changed).toBeGreaterThan(0);

      await getUndoButton(page).click();
      await expectDocument(page, original.digest, 'undo is exact');
    });
  });
}

// PEWORK-1856: an invalid field must go on blocking OK after another field has been edited.
test.describe('Filter ▸ Unsharp Mask… with one invalid field among valid ones', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 3 });

  test('refuses Enter and pointer OK, then commits the repaired combination as one state', async ({
    page,
  }, testInfo) => {
    const filter = FILTERS.find((entry) => entry.name === 'Unsharp Mask')!;
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await openFixture(page, testInfo);
    await keepDocument(page, 'original');
    const before = await settledHistoryCount(page);
    await openFilter(page, filter);

    await setField(page, 'amount', '300', '300 %');
    // Not a number: the field keeps the text, and the preview keeps the last valid amount.
    await field(page, 'amount').fill('-');
    await setField(page, 'radius', '2.5', '2.5 pixels');
    const partial = await referenceDigest(page, 'original', filter, { amount: 300, radius: 2.5, threshold: 0 });
    await expectDocument(page, partial, 'the valid field previews beside the last valid amount');

    const expectRefused = async (how: string) => {
      await expect(dialog(page, filter), how).toBeVisible();
      await expect(field(page, 'amount'), how).toHaveValue('-');
      await expect(field(page, 'amount'), how).toHaveAttribute('aria-invalid', 'true');
      await expect(field(page, 'amount'), how).toBeFocused();
      await expect(historyRows(page), how).toHaveCount(before);
      await expectDocument(page, partial, how);
    };
    await field(page, 'radius').press('Enter');
    await expectRefused('Enter in the valid field');
    await field(page, 'radius').focus();
    await page.getByTestId('filter-dialog-ok').click();
    await expectRefused('pointer OK');

    // Repaired by keyboard alone. A synthetic composing Enter is not a submit; a real IME is not covered here.
    await field(page, 'amount').fill('150');
    await field(page, 'amount').dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
    await expect(dialog(page, filter)).toBeVisible();
    await expect(historyRows(page), 'a composing Enter records nothing').toHaveCount(before);
    const combined = await referenceDigest(page, 'original', filter, { amount: 150, radius: 2.5, threshold: 0 });
    expect(combined).not.toBe(partial);
    await expectDocument(page, combined, 'the repaired amount previews with the other field');
    await field(page, 'amount').press('Enter');
    await expect(dialog(page, filter)).toBeHidden();
    await expectDocument(page, combined, 'OK commits exactly the combination shown');
    await expect(historyRows(page), 'one state').toHaveCount(before + 1);
  });
});

test.describe('the card’s golden vectors, through the filter processor in Chrome', () => {
  test('Unsharp Mask and High Pass give the vectors on the GPU, and the CPU reference gives the same bytes', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();

    const result = await page.evaluate(async () => {
      const filterUrl = '/src/tools/filter.ts';
      const registryUrl = '/src/filters/filter-registry.ts';
      const { filter, getLastFilterBackend } = (await import(
        /* @vite-ignore */ filterUrl
      )) as typeof import('../src/tools/filter.ts');
      const { getFilterDefinition } = (await import(
        /* @vite-ignore */ registryUrl
      )) as typeof import('../src/filters/filter-registry.ts');

      // Grey, opaque, 7 x 1: a canvas keeps opaque pixels exactly through a round trip.
      const spike = [128, 128, 128, 160, 128, 128, 128];
      const width = spike.length;
      const height = 1;
      const size = { width, height };
      const source = new OffscreenCanvas(width, height);
      const original = Uint8ClampedArray.from(spike.flatMap((value) => [value, value, value, 255]));
      source.getContext('2d')!.putImageData(new ImageData(original.slice(), width, height), 0, 0);
      const bitmap = await createImageBitmap(source);

      type Args = Parameters<ReturnType<typeof filter>>[0];
      const runStack = (type: 'sharpen.unsharp-mask' | 'other.high-pass', params: Record<string, number>) => {
        const [canvas] = filter({ bitmap, size })({
          toolName: 'filter',
          stack: {
            version: 2,
            edge: 'clamp',
            filters: [{ id: 'f', type, algo: 1, enabled: true, params }],
          },
        } as unknown as Args);
        const pixels = (canvas as OffscreenCanvas).getContext('2d')!.getImageData(0, 0, width, height).data;
        return { reds: Array.from({ length: width }, (_, i) => pixels[i * 4]!), backend: getLastFilterBackend() };
      };
      const reference = (type: 'sharpen.unsharp-mask' | 'other.high-pass', params: Record<string, number>) => {
        const out = getFilterDefinition(type).algorithms[1].cpu({ width, height, data: original }, params, 'clamp');
        return Array.from({ length: width }, (_, i) => out[i * 4]!);
      };

      const cases = [
        ['sharpen.unsharp-mask', { amount: 100, radius: 1, threshold: 0 }],
        ['sharpen.unsharp-mask', { amount: 100, radius: 1, threshold: 5 }],
        ['sharpen.unsharp-mask', { amount: 250, radius: 1, threshold: 0 }],
        ['other.high-pass', { radius: 1 }],
      ] as const;
      return cases.map(([type, params]) => ({
        type,
        params,
        ...runStack(type, params),
        cpu: reference(type, params),
      }));
    });

    const expected = [
      [128, 126, 120, 179, 120, 126, 128],
      [128, 128, 120, 179, 120, 128, 128],
      [128, 123, 108, 208, 108, 123, 128],
      [128, 126, 120, 147, 120, 126, 128],
    ];
    result.forEach(({ type, params, reds, backend, cpu }, index) => {
      const label = `${type} ${JSON.stringify(params)}`;
      expect(backend, `${label} ran on the WebGL2 runner`).toBe('webgl2');
      expect(reds, `${label} on the GPU path`).toEqual(expected[index]);
      expect(cpu, `${label} by the CPU reference`).toEqual(expected[index]);
    });
  });
});
