import { expect, test, type Page } from './fixtures/extended-test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup.ts';
import {
  loadImageData,
  getWorkspaceCanvas,
  drawLineFromDocument,
  type BoundingBox,
  type ImageDataResult,
} from './helpers/canvas-helpers';
import { decodeWorkspaceRaster } from './helpers/workspace-raster-read';
import { clickToolButton } from './helpers/toolbar-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { acceptDiscardPrompt, declineDiscardPrompt, discardPromptMessage } from './helpers/discard-prompt';
import { ConsolePolice } from './helpers/console-police';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import {
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
  type ExportFormat,
} from './export/helpers';

const FIXTURE = 'fixtures/split-half-red-blue.png';
const FIXTURE_WIDTH = 64;
const FIXTURE_SIZE = { width: FIXTURE_WIDTH, height: FIXTURE_WIDTH } as const;
const STROKE = '#ff0000';
const PNG: ExportFormat = { label: 'PNG', extension: '.png', verification: 'browser-pixels' };
const OUTPUT_NAME = 'refused-preview-retry';

type HeldOpenDecodeProbe = { armed: boolean; count: number; sourceUrl: string | null; release: () => void };
type HeldOpenDecodeWindow = Window & { __heldOpenDecodeProbe?: HeldOpenDecodeProbe };
type HistorySnapshot = { id: string | null; text: string; current: boolean }[];

async function openLevels(page: Page): Promise<void> {
  await page.getByTestId('header-image-menu-button').click();
  await page.getByTestId('image-menu-adjustments-button').click();
  await page.getByTestId('image-menu-adjustments-brightness-contrast-button').click();
}

async function readCanvasRaster(page: Page): Promise<ImageDataResult> {
  const png = await getWorkspaceCanvas(page).evaluate((canvas) => {
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error('Workspace canvas is missing');
    return canvas.toDataURL('image/png');
  });
  return decodeWorkspaceRaster(png);
}

function expectRasterEqual(actual: ImageDataResult, expected: ImageDataResult, label: string): void {
  expect(actual.width, `${label}: width`).toBe(expected.width);
  expect(actual.height, `${label}: height`).toBe(expected.height);
  expect(actual.data, `${label}: every RGBA pixel`).toEqual(expected.data);
}

async function waitForRasterEqual(page: Page, expected: ImageDataResult, label: string): Promise<void> {
  await expect
    .poll(async () => rasterEquals(await readCanvasRaster(page), expected), { message: label, timeout: 15_000 })
    .toBe(true);
  expectRasterEqual(await readCanvasRaster(page), expected, label);
}

function rasterEquals(actual: ImageDataResult, expected: ImageDataResult): boolean {
  return (
    actual.width === expected.width &&
    actual.height === expected.height &&
    actual.data.length === expected.data.length &&
    actual.data.every((value, index) => value === expected.data[index])
  );
}

async function readHistorySnapshot(page: Page): Promise<HistorySnapshot> {
  return page.getByTitle('Click to go back to this state').evaluateAll((rows) =>
    rows.map((row) => ({
      id: row.getAttribute('data-history-id'),
      text: row.textContent?.trim() ?? '',
      current: row.getAttribute('aria-current') === 'step',
    }))
  );
}

async function drawAcceptedRaster(page: Page): Promise<BoundingBox> {
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Workspace canvas has no visible bounds');
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, STROKE, true);
  await drawLineFromDocument(page, box, 8, 32, 56, 32, {}, FIXTURE_SIZE);
  return box;
}

async function isDocumentDirty(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
}

test('a refused Save preserves Levels pixels through held Open and verifies the drained retry', async ({
  browser,
  page,
}, testInfo) => {
  test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS * 2);
  await page.addInitScript((heldWidth) => {
    let releaseDecode!: () => void;
    const decodeGate = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });
    const probe: HeldOpenDecodeProbe = {
      armed: false,
      count: 0,
      sourceUrl: null,
      release: releaseDecode,
    };
    (window as HeldOpenDecodeWindow).__heldOpenDecodeProbe = probe;
    const createImageBitmap = window.createImageBitmap.bind(window);
    window.createImageBitmap = (async (...args: Parameters<typeof createImageBitmap>) => {
      const source = args[0];
      if (
        probe.armed &&
        source instanceof HTMLImageElement &&
        source.naturalWidth === heldWidth &&
        source.naturalHeight === heldWidth
      ) {
        probe.count += 1;
        probe.sourceUrl ??= source.currentSrc || source.src;
        await decodeGate;
      }
      return createImageBitmap(...args);
    }) as typeof window.createImageBitmap;
  }, FIXTURE_WIDTH);

  await page.goto('/');
  const dpr = await page.evaluate(() => window.devicePixelRatio);
  expect(dpr, 'the native roundtrip oracle uses document-resolution pixels').toBe(1);
  const canvas = getWorkspaceCanvas(page);
  const fixturePath = path.join(testInfo.config.rootDir, FIXTURE);
  const expectedFixture = await loadImageData(await readFile(fixturePath));
  const previousDocumentId = await page.getByTestId('dev-status-strip').getAttribute('data-document-id');
  const initialChooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expect(
    discardPromptMessage(page),
    'the fresh editor starts clean before loading the small fixture'
  ).toHaveCount(0);
  await (await initialChooser).setFiles(fixturePath);
  await expect
    .poll(
      async () => {
        const currentId = await page.getByTestId('dev-status-strip').getAttribute('data-document-id');
        const paintedId = await canvas.getAttribute('data-presentation-paint-document-id');
        const width = await canvas.evaluate((element) =>
          element instanceof HTMLCanvasElement ? element.width / window.devicePixelRatio : null
        );
        return currentId !== previousDocumentId && paintedId === currentId && width === FIXTURE_WIDTH;
      },
      { message: 'the clean editor opens the deterministic 64px native fixture' }
    )
    .toBe(true);
  expectRasterEqual(
    await readCanvasRaster(page),
    expectedFixture,
    'the opened fixture is the exact tiny source raster'
  );
  const cursorBeforeDraw = await canvas.getAttribute('data-presentation-paint-cursor');
  expect(cursorBeforeDraw, 'the source fixture has a committed paint cursor').toBeTruthy();
  await drawAcceptedRaster(page);
  await expect
    .poll(
      async () => {
        const cursor = await canvas.getAttribute('data-presentation-paint-cursor');
        return (
          cursor !== null && cursor !== cursorBeforeDraw && !rasterEquals(await readCanvasRaster(page), expectedFixture)
        );
      },
      { message: 'the accepted stroke changes both the paint cursor and exact source raster', timeout: 15_000 }
    )
    .toBe(true);
  const acceptedA = await readCanvasRaster(page);
  expect(acceptedA.data).not.toEqual(expectedFixture.data);
  const acceptedDocumentId = await page.getByTestId('dev-status-strip').getAttribute('data-document-id');
  const acceptedCursor = await canvas.getAttribute('data-presentation-paint-cursor');
  expect(acceptedDocumentId, 'the accepted document has an identity').toBeTruthy();
  expect(acceptedCursor, 'the accepted edit has a published history cursor').toBeTruthy();
  await expect(getUndoButton(page)).toBeEnabled();
  await expect(getRedoButton(page)).toBeDisabled();
  const acceptedHistory = await readHistorySnapshot(page);
  expect(acceptedHistory.length, 'the accepted History H is present in the panel').toBeGreaterThan(0);
  expect(acceptedHistory.at(-1)?.current, 'the last row identifies accepted History H').toBe(true);

  await openLevels(page);
  const brightness = page.getByRole('slider', { name: /Brightness/ });
  await expect(brightness).toBeVisible();
  await brightness.fill('-20');
  await expect(brightness).toHaveValue('-20');
  const reset = page.getByTestId('undo-button-reset');
  await expect(reset, 'Reset is the public signal that Levels retained a preview').toBeEnabled();
  await expect
    .poll(async () => !rasterEquals(await readCanvasRaster(page), acceptedA), {
      message: 'the retained Levels preview paints changed B pixels',
      timeout: 15_000,
    })
    .toBe(true);
  const stagedB = await readCanvasRaster(page);
  expect(Buffer.from(stagedB.data).equals(Buffer.from(acceptedA.data)), 'Levels stages visible pixels B').toBe(false);
  expect(await canvas.getAttribute('data-presentation-paint-cursor')).toBe(acceptedCursor);
  expect(await readHistorySnapshot(page), 'the uncommitted Levels preview preserves the full History H').toEqual(
    acceptedHistory
  );
  const dirtyBeforeOpen = await isDocumentDirty(page);
  expect(dirtyBeforeOpen, 'the accepted stroke and retained preview leave the document dirty before Open').toBe(true);
  await page.evaluate(() => {
    const probe = (window as HeldOpenDecodeWindow).__heldOpenDecodeProbe;
    if (!probe) throw new Error('The held Open decoder probe is unavailable');
    probe.armed = true;
  });

  const saveItem = page.getByTestId('header-file-save-button');
  // Keep the entire held interval inside this finally: an assertion failure at any point must settle the real native
  // browser operation before the page is torn down.
  try {
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-open-button').click();
    await expect(discardPromptMessage(page)).toHaveText('Discard unsaved changes and open another file?');
    await acceptDiscardPrompt(page);
    await (await chooser).setFiles(fixturePath);
    await expect
      .poll(() => page.evaluate(() => (window as HeldOpenDecodeWindow).__heldOpenDecodeProbe?.count ?? 0), {
        message: 'the real PNG decode is held after File > Open accepted Discard',
      })
      .toBe(1);
    await expect(page.getByTestId('file-open-notice')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => (window as HeldOpenDecodeWindow).__heldOpenDecodeProbe?.sourceUrl ?? null))
      .toMatch(/^blob:/);

    let downloads = 0;
    page.on('download', () => {
      downloads += 1;
    });
    if (!(await saveItem.isVisible())) await page.getByTestId('header-file-menu-button').click();
    await expect(saveItem, 'File > Save remains enabled and receives the real user click').toBeEnabled();
    await saveItem.click();
    await expect(page.getByTestId('save-dialog')).toHaveCount(0);
    expect(downloads, 'a refused lower-level flush cannot start a download').toBe(0);
    await expect(getUndoButton(page)).toBeEnabled();
    await expect(getRedoButton(page)).toBeDisabled();
    await expect(reset, 'the refused flush keeps the retained Levels preview').toBeEnabled();
    await expect(brightness).toHaveValue('-20');
    await expect(page.getByTestId('dev-status-strip')).toHaveAttribute('data-document-id', acceptedDocumentId!);
    await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', acceptedCursor!);
    expectRasterEqual(await readCanvasRaster(page), stagedB, 'the held Open and refused Save preserve staged B');
    expect(await isDocumentDirty(page), 'the refused Save leaves accepted dirty state unchanged').toBe(dirtyBeforeOpen);
    expect(await readHistorySnapshot(page), 'the refused Save preserves all of accepted History H').toEqual(
      acceptedHistory
    );
    if (await saveItem.isVisible()) await page.getByTestId('header-file-menu-button').click();

    // Reset cancels this draft to renew Open's discard approval. After native work settles, decline the renewed
    // prompt to keep accepted A. The successful retry below therefore verifies the same B pixels after restaging.
    await reset.click();
    await expect(reset).toBeDisabled();
    await expect(brightness).toHaveValue('0');
    await waitForRasterEqual(page, acceptedA, 'Reset cancels only the retained preview');
    await page.evaluate(() => (window as HeldOpenDecodeWindow).__heldOpenDecodeProbe?.release());
    await expect(discardPromptMessage(page)).toHaveText('Discard unsaved changes and open another file?');
    await declineDiscardPrompt(page);
    await expect(page.getByTestId('file-open-notice')).toHaveCount(0);
    await expect(page.getByTestId('dev-status-strip')).toHaveAttribute('data-document-id', acceptedDocumentId!);
    await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', acceptedCursor!);
    expectRasterEqual(await readCanvasRaster(page), acceptedA, 'declining the renewed Open keeps accepted A');
    expect(await isDocumentDirty(page), 'declining Open retains the original dirty state').toBe(dirtyBeforeOpen);
  } finally {
    await page.evaluate(() => (window as HeldOpenDecodeWindow).__heldOpenDecodeProbe?.release());
  }

  await brightness.fill('-20');
  await expect(brightness).toHaveValue('-20');
  await expect(reset).toBeEnabled();
  await waitForRasterEqual(page, stagedB, 'the same exact B pixels are restaged after drain');
  expect(await readHistorySnapshot(page), 'restaging equal Levels pixels preserves accepted History H').toEqual(
    acceptedHistory
  );

  if (await saveItem.isVisible()) await saveItem.click();
  else await openSaveDialog(page);
  await expect(page.getByTestId('save-dialog')).toBeVisible();
  await fillSaveDialog(page, OUTPUT_NAME, PNG.label);
  const download = await submitSaveDialogForDownload(page, PNG);
  expect(download.suggestedFilename()).toBe(`${OUTPUT_NAME}.png`);
  const savedPath = path.join(testInfo.outputDir, download.suggestedFilename());
  await download.saveAs(savedPath);
  const exportedB = await loadImageData(await readFile(savedPath));
  expectRasterEqual(exportedB, stagedB, 'the downloaded PNG exactly stores staged B');
  await waitForRasterEqual(page, stagedB, 'the successful Save leaves exact B painted in the document');
  await expect.poll(() => readHistorySnapshot(page)).toHaveLength(acceptedHistory.length + 1);
  const historyAfterSave = await readHistorySnapshot(page);
  expect(historyAfterSave).toHaveLength(acceptedHistory.length + 1);
  expect(historyAfterSave.slice(0, acceptedHistory.length).map(({ id, text }) => ({ id, text }))).toEqual(
    acceptedHistory.map(({ id, text }) => ({ id, text }))
  );
  expect(historyAfterSave.at(-1)?.current, 'the one new Save entry is current').toBe(true);
  await expect
    .poll(() => isDocumentDirty(page), { message: 'accepted Save acknowledges the current document' })
    .toBe(false);

  await expect.poll(() => canvas.getAttribute('data-presentation-paint-cursor')).not.toBe(acceptedCursor);
  const committedCursor = await canvas.getAttribute('data-presentation-paint-cursor');
  expect(committedCursor, 'the successful Save committed the preview').not.toBe(acceptedCursor);
  await getUndoButton(page).click();
  await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', acceptedCursor!);
  await waitForRasterEqual(page, acceptedA, 'one Undo returns exactly to accepted A');
  const expectedHistoryAfterUndo = historyAfterSave.map((entry, index) => ({
    ...entry,
    current: index === historyAfterSave.length - 2,
  }));
  await expect.poll(() => readHistorySnapshot(page)).toEqual(expectedHistoryAfterUndo);
  await expect.poll(() => isDocumentDirty(page), { message: 'Undo makes the saved B document dirty' }).toBe(true);
  await getRedoButton(page).click();
  await expect(canvas).toHaveAttribute('data-presentation-paint-cursor', committedCursor!);
  await waitForRasterEqual(page, stagedB, 'one Redo returns exactly to staged B');
  await expect.poll(() => readHistorySnapshot(page)).toEqual(historyAfterSave);
  await expect.poll(() => isDocumentDirty(page), { message: 'Redo restores the accepted Save receipt' }).toBe(false);

  if (await saveItem.isVisible()) await saveItem.click();
  else await openSaveDialog(page);
  await expect(page.getByTestId('save-dialog-filename-input')).toHaveValue(OUTPUT_NAME);
  await page.getByTestId('save-dialog-cancel-button').click();
  const savedDocumentId = await page.getByTestId('dev-status-strip').getAttribute('data-document-id');
  const savedOpenChooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expect(discardPromptMessage(page), 'the accepted Save receipt leaves the current cursor clean').toHaveCount(0);
  await (await savedOpenChooser).setFiles(savedPath);
  await expect
    .poll(
      async () => {
        const currentId = await page.getByTestId('dev-status-strip').getAttribute('data-document-id');
        const paintedId = await canvas.getAttribute('data-presentation-paint-document-id');
        return Boolean(currentId) && currentId !== savedDocumentId && paintedId === currentId;
      },
      { message: 'Save receipt permits a clean document replacement', timeout: 30_000 }
    )
    .toBe(true);
  await waitForRasterEqual(page, exportedB, 'opening without a discard prompt restores exported B');

  const verificationContext = await browser.newContext();
  let verificationPolice: ConsolePolice | null = null;
  try {
    await verificationContext.addInitScript((defaultDocumentKey) => {
      localStorage.setItem('lightshopy_landing_viewed', 'true');
      sessionStorage.setItem(defaultDocumentKey, '1');
    }, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
    await verificationContext.route('https://www.googletagmanager.com/**', async (route) => {
      const contentType = route.request().url().includes('/ns.html?') ? 'text/html' : 'application/javascript';
      await route.fulfill({ status: 200, contentType, body: '' });
    });
    const verificationPage = await verificationContext.newPage();
    verificationPolice = new ConsolePolice(verificationPage);
    verificationPolice.attach();
    await verificationPage.goto('/');
    await expect(getWorkspaceCanvas(verificationPage)).toBeVisible();
    const previousVerificationDocumentId = await verificationPage
      .getByTestId('dev-status-strip')
      .getAttribute('data-document-id');
    expect(
      previousVerificationDocumentId,
      'the independent context starts with its own document identity'
    ).toBeTruthy();
    const verificationChooser = verificationPage.waitForEvent('filechooser');
    await verificationPage.getByTestId('header-file-menu-button').click();
    await verificationPage.getByTestId('header-file-open-button').click();
    await (await verificationChooser).setFiles(savedPath);
    await expect
      .poll(
        async () => {
          const status = await verificationPage.getByTestId('dev-status-strip').getAttribute('data-document-id');
          const painted = await getWorkspaceCanvas(verificationPage).getAttribute(
            'data-presentation-paint-document-id'
          );
          return Boolean(status) && status !== previousVerificationDocumentId && painted === status;
        },
        { message: 'the downloaded PNG is opened in an independent browser context', timeout: 30_000 }
      )
      .toBe(true);
    await waitForRasterEqual(verificationPage, exportedB, 'a fresh context reopens exact exported B');
  } finally {
    try {
      verificationPolice?.assertClean(testInfo);
    } finally {
      await verificationContext.close();
    }
  }
});
