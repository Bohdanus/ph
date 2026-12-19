import { setFilterLiveAdmissionForTest } from './helpers/filter-live-admission';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { REAL_PHOTO_FILTER_TEST_TIMEOUT_MS } from './helpers/timeouts';

// Exercise the explicit Apply fallback. Automatic sessions have separate coverage.
test.beforeEach(async ({ page }) => setFilterLiveAdmissionForTest(page, false));

/**
 * PEWORK-625: Gaussian Blur, Unsharp Mask and High Pass through the Filter menu and their dialogs, on a REAL
 * photograph of 16 megapixels at its native resolution. OPT-IN: a default run does not collect this file
 * (`e2e/global-setup/opt-in-specs.ts`), because the photograph is not in the repository.
 *
 *   PH_REAL_PHOTO_PATH=/path/to/khwa-ttu.jpg npm run test:e2e -- e2e/filter-real-photo.spec.ts
 *
 * THE PHOTOGRAPH (recorded here so a person can fetch the same bytes; the file is 5.9 MB and is not committed)
 *   Title:      "!Khwa ttu.jpg", Wikimedia Commons, https://commons.wikimedia.org/wiki/File:!Khwa_ttu.jpg
 *   Direct:     https://upload.wikimedia.org/wikipedia/commons/4/4a/%21Khwa_ttu.jpg
 *   Author:     User:Axxter99, own work, taken 22 January 2023
 *   License:    CC0 1.0 (public domain dedication)
 *   Format:     JPEG, 4624 x 3468 = 16,036,032 pixels (16.0 MP), 5,871,391 bytes, EXIF orientation 3 (rotate 180)
 *   sha256:     07cef8e10c889b7ea31e4e60ce16274ac07b57f6df32988ee086d8be6e47f81a
 * The file's sha256 is checked before any test uses it, and a different file fails the run rather than being
 * accepted: what is proven here is a statement about these bytes.
 *
 * WHAT IT PROVES, per filter, through the real File > Open path, Filter menu and dialog:
 *   - the preview changes the document's pixels, on the GPU (`getLastFilterBackend() === 'webgl2'`);
 *   - Cancel restores the original pixels exactly (every one of the 64 MB of RGBA bytes) and records no history state;
 *   - OK commits exactly what the preview showed, as exactly ONE titled history state;
 *   - undo restores the original bytes exactly, redo restores the committed bytes exactly, and neither adds a state.
 *
 * WHAT IT DOES NOT PROVE: values. There is no CPU reference at 16 MP here (the dialog specs on a 960 x 640 photograph,
 * `filter-gaussian-dialog.spec.ts` and `filter-sharpen-dialog.spec.ts`, compare the GPU's bytes with the CPU reference's);
 * this spec shows the same path holds together at full size. It does not compare with Photoshop.
 *
 * HOW PIXELS ARE COMPARED. The workspace canvas holds the document at its own size at a backing scale of 1 (headless
 * Chrome). The page keeps two whole-canvas snapshots (the original and the first preview, 64 MB each) and each check
 * counts, inside the page, the bytes that differ from a snapshot; nothing of 16 MP crosses to the test process but a
 * number. Exactly 0 differing bytes is "restored exactly", which is stronger than a hash.
 */
const PHOTO_ENV = 'PH_REAL_PHOTO_PATH';
const PHOTO = {
  width: 4624,
  height: 3468,
  bytes: 5_871_391,
  sha256: '07cef8e10c889b7ea31e4e60ce16274ac07b57f6df32988ee086d8be6e47f81a',
} as const;
const SIZE = { width: PHOTO.width, height: PHOTO.height };
/** Each snapshot or read is width x height x 4 bytes. */
const DOCUMENT_BYTES = PHOTO.width * PHOTO.height * 4;
/** A preview must change at least this many bytes (0.1% of the document), so "changed" is not a stray pixel. */
const MIN_CHANGED_BYTES = Math.floor(DOCUMENT_BYTES / 1000);
/** One whole-document filter on 16 MP, with a 64 MB readback behind each poll. */
const PIXEL_POLL = { timeout: 120_000, intervals: [1_000] };

/** What one filter is asked for: the fields to type, in order, and what its slider then reads. */
type FilterCase = {
  name: string;
  /** The submenu's and the item's test id slugs. */
  category: string;
  item: string;
  /** The field that has focus when the dialog opens. */
  firstField: string;
  edits: { key: string; text: string; valuetext: string }[];
};

const FILTERS: FilterCase[] = [
  {
    name: 'Gaussian Blur',
    category: 'blur',
    item: 'gaussian-blur',
    firstField: 'radius',
    edits: [{ key: 'radius', text: '6.5', valuetext: '6.5 pixels' }],
  },
  {
    name: 'Unsharp Mask',
    category: 'sharpen',
    item: 'unsharp-mask',
    firstField: 'amount',
    edits: [
      { key: 'amount', text: '300', valuetext: '300 %' },
      { key: 'radius', text: '2.5', valuetext: '2.5 pixels' },
      { key: 'threshold', text: '4', valuetext: '4' },
    ],
  },
  {
    name: 'High Pass',
    category: 'other',
    item: 'high-pass',
    firstField: 'radius',
    edits: [{ key: 'radius', text: '3.7', valuetext: '3.7 pixels' }],
  },
];

const photoPath = process.env[PHOTO_ENV] ? path.resolve(process.env[PHOTO_ENV]) : null;
const photoMissing =
  photoPath === null ? `${PHOTO_ENV} is not set` : existsSync(photoPath) ? null : `${photoPath} does not exist`;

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
      { message: 'the History panel settles', intervals: [750], timeout: 30_000 }
    )
    .toBe(true);
  return previous;
}

/** File > Open, as a person does it, with the photograph. */
async function openPhoto(page: Page, file: string) {
  const fileChooserPromise = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles(file);
  await expect
    .poll(() => readWorkspaceDocumentSize(page, 'real photo open').catch(() => null), {
      message: 'the 16 MP photograph opens at its native size',
      timeout: 120_000,
      intervals: [1_000],
    })
    .toEqual(SIZE);
  await expect(page.getByTestId('layer-row')).toHaveCount(1);
}

/** Keeps the workspace canvas's current pixels in the page under `name`; returns their size and FNV-1a digest. */
async function keepDocument(page: Page, name: string): Promise<{ width: number; height: number; digest: string }> {
  return getWorkspaceCanvas(page).evaluate((node, key) => {
    const canvas = node as HTMLCanvasElement;
    if (canvas.hasAttribute('data-hidpi-ratio')) {
      throw new Error(`the workspace canvas is at ${canvas.getAttribute('data-hidpi-ratio')}x; exact reads need 1x`);
    }
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const store = ((window as unknown as { __realPhotoKept?: Record<string, unknown> }).__realPhotoKept ??= {});
    store[key] = { width: canvas.width, height: canvas.height, data };
    let hash = 0x811c9dc5;
    for (let i = 0; i < data.length; i++) hash = Math.imul(hash ^ data[i]!, 0x01000193) >>> 0;
    return { width: canvas.width, height: canvas.height, digest: hash.toString(16).padStart(8, '0') };
  }, name);
}

/** How many bytes of the canvas's RGBA differ from the snapshot `name`. A canvas of another size is an error. */
async function differingBytes(page: Page, name: string): Promise<number> {
  return getWorkspaceCanvas(page).evaluate((node, key) => {
    const canvas = node as HTMLCanvasElement;
    const kept = (
      window as unknown as {
        __realPhotoKept?: Record<string, { width: number; height: number; data: Uint8ClampedArray }>;
      }
    ).__realPhotoKept?.[key];
    if (!kept) throw new Error(`no snapshot named ${key}`);
    if (canvas.width !== kept.width || canvas.height !== kept.height) {
      throw new Error(`canvas is ${canvas.width}x${canvas.height}, snapshot ${key} is ${kept.width}x${kept.height}`);
    }
    const now = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let differing = 0;
    for (let i = 0; i < now.length; i++) if (now[i] !== kept.data[i]) differing++;
    return differing;
  }, name);
}

async function expectDocumentEquals(page: Page, name: string, message: string) {
  await expect.poll(() => differingBytes(page, name), { message, ...PIXEL_POLL }).toBe(0);
}

async function lastFilterBackend(page: Page): Promise<string | null> {
  return page.evaluate(async () => {
    const url = '/src/tools/filter.ts';
    const module = (await import(/* @vite-ignore */ url)) as { getLastFilterBackend(): string | null };
    return module.getLastFilterBackend();
  });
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

/** Types each field and waits until its slider reads the value: the value has been taken. */
async function applyEdits(page: Page, filter: FilterCase) {
  for (const edit of filter.edits) {
    await field(page, edit.key).fill(edit.text);
    await expect(page.getByTestId(`filter-dialog-param-${edit.key}-slider`)).toHaveAttribute(
      'aria-valuetext',
      edit.valuetext
    );
  }
}

test.describe('Filters on a real 16 MP photograph (opt-in, PEWORK-625)', () => {
  test.skip(photoMissing !== null, `the real photograph is not available: ${photoMissing}`);
  test.describe.configure({ timeout: REAL_PHOTO_FILTER_TEST_TIMEOUT_MS });

  test.beforeAll(() => {
    const bytes = readFileSync(photoPath!);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== PHOTO.sha256 || bytes.length !== PHOTO.bytes) {
      throw new Error(
        `${photoPath} is not the recorded photograph: sha256 ${sha256} (${bytes.length} bytes), expected ${PHOTO.sha256} (${PHOTO.bytes} bytes). ` +
          'Fetch https://upload.wikimedia.org/wikipedia/commons/4/4a/%21Khwa_ttu.jpg and point PH_REAL_PHOTO_PATH at it.'
      );
    }
  });

  for (const filter of FILTERS) {
    test(`${filter.name}: the preview changes pixels, Cancel restores them exactly, OK is one state, undo and redo are exact`, async ({
      page,
    }, testInfo) => {
      const note = (type: string, description: string) => testInfo.annotations.push({ type, description });
      const startedAt = Date.now();
      await page.goto('/');
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      await openPhoto(page, photoPath!);
      const original = await keepDocument(page, 'original');
      expect(original, 'the workspace canvas holds the document at its own size').toMatchObject(SIZE);
      const before = await settledHistoryCount(page);
      note('real-photo-open', `${original.width}x${original.height} opened and read in ${Date.now() - startedAt} ms`);

      // Preview: the dialog opens, the fields take the values, and the document's pixels change on the GPU.
      const previewStartedAt = Date.now();
      await openFilter(page, filter);
      await expect(page.getByRole('checkbox', { name: 'Preview' })).toBeChecked();
      await applyEdits(page, filter);
      await expect
        .poll(() => differingBytes(page, 'original'), { message: 'the preview changes the pixels', ...PIXEL_POLL })
        .toBeGreaterThan(MIN_CHANGED_BYTES);
      expect(await lastFilterBackend(page), 'the preview ran on the GPU').toBe('webgl2');
      // The preview settles: two successive snapshots of it agree, and the last one is kept as `preview`.
      let settled = '';
      let preview = await keepDocument(page, 'preview');
      await expect
        .poll(
          async () => {
            const next = await keepDocument(page, 'preview');
            const same = next.digest === settled;
            settled = next.digest;
            preview = next;
            return same;
          },
          { message: 'the preview settles', ...PIXEL_POLL }
        )
        .toBe(true);
      expect(preview.digest, 'the preview is not the original').not.toBe(original.digest);
      const changed = await differingBytes(page, 'original');
      note(
        'real-photo-preview',
        `${filter.name}: preview in ${Date.now() - previewStartedAt} ms, ${changed} of ${DOCUMENT_BYTES} bytes changed (${((100 * changed) / DOCUMENT_BYTES).toFixed(1)}%), digest ${original.digest} -> ${preview.digest}`
      );
      await expect(historyRows(page), 'a preview records no state').toHaveCount(before);

      // Cancel restores every byte and records nothing.
      const cancelStartedAt = Date.now();
      await page.getByTestId('filter-dialog-cancel').click();
      await expect(dialog(page, filter)).toBeHidden();
      await expectDocumentEquals(page, 'original', 'Cancel restores the original pixels exactly');
      await expect(historyRows(page), 'Cancel records no state').toHaveCount(before);
      note('real-photo-cancel', `${filter.name}: Cancel restored the original in ${Date.now() - cancelStartedAt} ms`);

      // OK commits what the preview showed, as exactly one titled state.
      const okStartedAt = Date.now();
      await openFilter(page, filter);
      await applyEdits(page, filter);
      await expectDocumentEquals(page, 'preview', 'the preview is the same again after a Cancel');
      await page.getByTestId('filter-dialog-ok').click();
      await expect(dialog(page, filter)).toBeHidden();
      await expectDocumentEquals(page, 'preview', 'OK commits exactly what the preview showed');
      await expect(historyRows(page), 'OK records exactly one state').toHaveCount(before + 1);
      await expect(historyRows(page).first()).toContainText(filter.name);
      expect(await lastFilterBackend(page), 'the commit ran on the GPU').toBe('webgl2');
      note('real-photo-commit', `${filter.name}: OK committed in ${Date.now() - okStartedAt} ms`);

      // Undo and redo are exact, and add no state.
      const undoStartedAt = Date.now();
      await getUndoButton(page).click();
      await expectDocumentEquals(page, 'original', 'undo restores the original pixels exactly');
      const undoMs = Date.now() - undoStartedAt;
      await expect(historyRows(page), 'undo adds no state').toHaveCount(before + 1);
      const redoStartedAt = Date.now();
      await getRedoButton(page).click();
      await expectDocumentEquals(page, 'preview', 'redo restores the committed pixels exactly');
      const redoMs = Date.now() - redoStartedAt;
      await expect(historyRows(page), 'redo adds no state').toHaveCount(before + 1);
      await expect(historyRows(page).first()).toContainText(filter.name);
      note(
        'real-photo-undo-redo',
        `${filter.name}: undo ${undoMs} ms, redo ${redoMs} ms; whole test ${Date.now() - startedAt} ms`
      );
    });
  }
});
