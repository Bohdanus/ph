import { expect, test, type Download, type Page, type TestInfo } from './fixtures/extended-test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  drawLineFromDocument,
  getWorkspaceCanvas,
  loadImageData,
  type ImageDataResult,
} from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { isAvifSaveFailurePath } from './helpers/console-police';
import { getUndoButton } from './helpers/history-helpers';
import {
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
  type ExportFormat,
} from './export/helpers';

const FIXTURE = 'fixtures/split-half-red-blue.png';
const DOCUMENT_SIZE = { width: 64, height: 64 } as const;
const AVIF: ExportFormat = { label: 'AVIF', extension: '.avif', verification: 'browser-pixels' };

type EncoderResource = {
  url: string;
  resourceType: string;
  initiatedBy: 'prewarm' | 'after-prewarm' | 'first-save' | 'retry';
  status: 'pending' | 'failed' | 'responded';
  responseStatus?: number;
};

async function openDirtyAsymmetricDocument(
  page: Page,
  testInfo: TestInfo,
  waitUntil: 'load' | 'domcontentloaded' | 'commit' = 'load'
): Promise<void> {
  await page.goto('/', { waitUntil });
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();

  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooserPromise).setFiles(path.join(testInfo.config.rootDir, FIXTURE));
  await expect
    .poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.width / window.devicePixelRatio))
    .toBe(DOCUMENT_SIZE.width);

  const beforeDraw = await canvas.evaluate((element: HTMLCanvasElement) => element.toDataURL('image/png'));
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, '#ff0000', true);
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Workspace canvas has no visible bounds after opening the asymmetric fixture');
  await drawLineFromDocument(page, box, 8, 8, 56, 48, {}, DOCUMENT_SIZE);
  await expect
    .poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.toDataURL('image/png')))
    .not.toBe(beforeDraw);
  await expect(getUndoButton(page)).toBeEnabled();
}

async function downloadAndReadAvif(page: Page, testInfo: TestInfo): Promise<ImageDataResult> {
  const download: Download = await submitSaveDialogForDownload(page, AVIF);
  const savedPath = path.join(testInfo.outputDir, path.basename(download.suggestedFilename()));
  await download.saveAs(savedPath);
  const bytes = await readFile(savedPath);
  expect(bytes.byteLength, 'the AVIF download should contain encoded bytes').toBeGreaterThan(100);
  const decoded = await loadImageData(bytes);
  expect(decoded.width, 'the AVIF decoder should preserve document width').toBe(DOCUMENT_SIZE.width);
  expect(decoded.height, 'the AVIF decoder should preserve document height').toBe(DOCUMENT_SIZE.height);
  return decoded;
}

async function saveAndReadAvif(page: Page, testInfo: TestInfo, fileName: string): Promise<ImageDataResult> {
  await openSaveDialog(page);
  await fillSaveDialog(page, fileName, AVIF.label);
  return downloadAndReadAvif(page, testInfo);
}

function pixelAt(image: ImageDataResult, x: number, y: number): readonly [number, number, number] {
  const offset = (y * image.width + x) * 4;
  return [image.data[offset]!, image.data[offset + 1]!, image.data[offset + 2]!];
}

function expectCodecMarker(actual: readonly number[], expected: readonly number[], label: string): void {
  for (let channel = 0; channel < 3; channel += 1) {
    expect(
      Math.abs(actual[channel]! - expected[channel]!),
      `${label} channel ${channel} should remain within the existing AVIF round-trip budget`
    ).toBeLessThanOrEqual(40);
  }
}

function expectAsymmetricMarkers(decoded: ImageDataResult): void {
  // Sample distinct areas on both source halves and the red edit. AVIF is lossy, so use a
  // fixed codec allowance while requiring the original asymmetry and accepted edit to survive.
  expectCodecMarker(pixelAt(decoded, 16, 48), [255, 0, 0], 'left red marker');
  expectCodecMarker(pixelAt(decoded, 48, 16), [0, 0, 255], 'right blue marker');
  // This location is blue in the source image and covered by the deliberate red edit.
  // It proves retry encoded the accepted dirty state, not just the original fixture.
  expectCodecMarker(pixelAt(decoded, 48, 40), [255, 0, 0], 'dirty edit marker');
}

async function isDocumentDirty(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
}

test.describe('AVIF encoder startup retry', () => {
  test('the mounted Save dialog exports and independently decodes AVIF when startup is healthy', async ({
    page,
  }, testInfo) => {
    test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
    await openDirtyAsymmetricDocument(page, testInfo);

    const decoded = await saveAndReadAvif(page, testInfo, 'avif-startup-control');
    expectAsymmetricMarkers(decoded);
    await expect(page.getByTestId('save-dialog')).toHaveCount(0);
  });

  test('a failed encoder startup keeps the dirty document and permits an explicit retry', async ({
    page,
  }, testInfo) => {
    test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);

    const encoderRequests: EncoderResource[] = [];
    let releaseFirstRequest!: () => void;
    const firstRequestGate = new Promise<void>((resolve) => {
      releaseFirstRequest = resolve;
    });
    let firstRequestSeen!: (url: string) => void;
    const firstSaveRequest = new Promise<string>((resolve) => {
      firstRequestSeen = resolve;
    });
    const consoleErrors: Array<{ text: string; url: string; lineNumber: number }> = [];
    const consoleWarnings: string[] = [];
    const matchingEncoderPath = /\/codec\/enc\/avif_enc(?:_mt)?\.wasm$/;
    let stage: EncoderResource['initiatedBy'] = 'prewarm';

    await page.route('**/*avif_enc*.wasm*', async (route) => {
      const request = route.request();
      const url = request.url();
      const pathname = new URL(url).pathname;
      // Vite's `?url` module wrapper has the same `.wasm` pathname but is a script
      // that must load for the app to mount. Fault only the runtime fetch of the codec.
      if (request.resourceType() !== 'fetch' || !matchingEncoderPath.test(pathname)) {
        await route.continue();
        return;
      }

      encoderRequests.push({ url, resourceType: request.resourceType(), initiatedBy: stage, status: 'pending' });
      if (encoderRequests.length === 1) {
        await route.abort('failed');
        return;
      }
      if (encoderRequests.length === 2) {
        firstRequestSeen(url);
        await firstRequestGate;
        const saveResource = encoderRequests[1];
        if (saveResource) saveResource.status = 'failed';
        await route.abort('failed');
        return;
      }
      await route.continue();
    });
    page.on('response', (response) => {
      const request = response.request();
      if (request.resourceType() !== 'fetch' || !matchingEncoderPath.test(new URL(response.url()).pathname)) return;
      const pending = encoderRequests.find((entry) => entry.url === response.url() && entry.status === 'pending');
      if (pending) {
        pending.status = 'responded';
        pending.responseStatus = response.status();
      }
    });
    page.on('requestfailed', (request) => {
      if (request.resourceType() !== 'fetch' || !matchingEncoderPath.test(new URL(request.url()).pathname)) return;
      const pending = encoderRequests.find((entry) => entry.url === request.url() && entry.status === 'pending');
      if (pending) pending.status = 'failed';
    });
    page.on('console', (message) => {
      if (message.type() === 'error') {
        const location = message.location();
        consoleErrors.push({ text: message.text(), url: location.url, lineNumber: location.lineNumber });
      } else if (message.type() === 'warning') {
        consoleWarnings.push(message.text());
      }
    });

    let downloadCount = 0;
    page.on('download', () => {
      downloadCount += 1;
    });

    try {
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await expect.poll(() => encoderRequests.length).toBe(1);
      await expect.poll(() => encoderRequests[0]?.status).toBe('failed');
      await expect
        .poll(() => consoleWarnings.some((text) => text.startsWith('AVIF encoder pre-warm failed:')))
        .toBe(true);
      expect(encoderRequests[0]?.initiatedBy).toBe('prewarm');
      expect(encoderRequests).toHaveLength(1);
      stage = 'after-prewarm';

      // The initial background prewarm was refused and is recorded separately. The
      // first user Save must now make and fail its own startup request; it cannot pass
      // because the prewarm silently recovered before the Save reached the encoder.
      const chooserPromise = page.waitForEvent('filechooser');
      await page.getByTestId('header-file-menu-button').click();
      await page.getByTestId('header-file-open-button').click();
      await (await chooserPromise).setFiles(path.join(testInfo.config.rootDir, FIXTURE));
      const canvas = getWorkspaceCanvas(page);
      await expect
        .poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.width / window.devicePixelRatio))
        .toBe(DOCUMENT_SIZE.width);
      const beforeDraw = await canvas.evaluate((element: HTMLCanvasElement) => element.toDataURL('image/png'));
      await clickToolButton(page, 'draw');
      await setForegroundColor(page, '#ff0000', true);
      const box = await canvas.boundingBox();
      if (!box) throw new Error('Workspace canvas has no visible bounds after opening the asymmetric fixture');
      await drawLineFromDocument(page, box, 8, 8, 56, 48, {}, DOCUMENT_SIZE);
      await expect
        .poll(() => canvas.evaluate((element: HTMLCanvasElement) => element.toDataURL('image/png')))
        .not.toBe(beforeDraw);
      const acceptedPixels = await canvas.evaluate((element: HTMLCanvasElement) => element.toDataURL('image/png'));
      const historyRows = page.locator('[data-history-id]');
      const acceptedHistory = await historyRows.evaluateAll((rows) =>
        rows.map((row) => ({ id: row.getAttribute('data-history-id'), current: row.getAttribute('aria-current') }))
      );
      expect(acceptedHistory.length, 'the dirty document should have mounted History rows').toBeGreaterThan(0);
      expect(
        acceptedHistory.some((row) => row.current === 'step'),
        'one accepted History row should be current'
      ).toBe(true);
      expect(await isDocumentDirty(page), 'the loaded drawing should be dirty before Save').toBe(true);
      const undoWasEnabled = await getUndoButton(page).isEnabled();
      expect(undoWasEnabled).toBe(true);

      await openSaveDialog(page);
      await fillSaveDialog(page, 'avif-startup-retry', AVIF.label);
      const submit = page.getByTestId('save-dialog-submit-button');
      stage = 'first-save';
      await submit.click();
      await expect(submit, 'the actual Save attempt should be waiting on the held encoder startup').toHaveText(
        'Saving...'
      );
      const heldEncoderUrl = await firstSaveRequest;
      expect(new URL(heldEncoderUrl).pathname).toMatch(/\/codec\/enc\/avif_enc(?:_mt)?\.wasm$/);
      expect(encoderRequests).toHaveLength(2);
      expect(encoderRequests[1]?.initiatedBy).toBe('first-save');

      releaseFirstRequest();
      const error = page.getByTestId('save-dialog-error');
      await expect(error).toBeVisible();
      await expect(error).toContainText('Unable to save the file:');
      await expect(page.getByTestId('save-dialog')).toBeVisible();
      await expect(submit).toHaveText('Save');
      await expect(submit).toBeEnabled();
      await expect(page.getByTestId('save-dialog-filename-input')).toHaveValue('avif-startup-retry');
      await expect(page.getByTestId('save-dialog-format-select')).toHaveValue('image/avif');
      expect(downloadCount, 'a failed encoder startup must not start a download').toBe(0);
      await expect.poll(() => encoderRequests[1]?.status).toBe('failed');
      expect(encoderRequests.map((entry) => entry.status)).toEqual(['failed', 'failed']);

      const pixelsAfterFailure = await canvas.evaluate((element: HTMLCanvasElement) => element.toDataURL('image/png'));
      expect(pixelsAfterFailure, 'the accepted document pixels must survive the refused Save').toBe(acceptedPixels);
      expect(
        await historyRows.evaluateAll((rows) =>
          rows.map((row) => ({ id: row.getAttribute('data-history-id'), current: row.getAttribute('aria-current') }))
        ),
        'the failed Save must not change accepted History'
      ).toEqual(acceptedHistory);
      await expect(getUndoButton(page), 'Undo must survive the failed Save').toBeEnabled();
      expect(await isDocumentDirty(page), 'the document must remain dirty after the failed Save').toBe(true);

      stage = 'retry';
      const decoded = await downloadAndReadAvif(page, testInfo);
      expectAsymmetricMarkers(decoded);
      await expect(page.getByTestId('save-dialog')).toHaveCount(0);
      await expect.poll(() => encoderRequests.length).toBe(3);
      await expect.poll(() => encoderRequests[2]?.status).toBe('responded');
      expect(encoderRequests[2]?.resourceType).toBe('fetch');
      expect(encoderRequests[2]?.responseStatus).toBeGreaterThanOrEqual(200);
      expect(encoderRequests[2]?.responseStatus).toBeLessThan(300);
      expect(encoderRequests[2]?.url).toBe(heldEncoderUrl);
      expect(encoderRequests[2]?.initiatedBy).toBe('retry');
      expect(encoderRequests.map((entry) => entry.status)).toEqual(['failed', 'failed', 'responded']);
      expect(downloadCount, 'the explicit retry should produce exactly one download').toBe(1);
      expect(await isDocumentDirty(page), 'the failed export must not mark the document clean').toBe(true);
      await testInfo.attach('avif-startup-console-error.json', {
        body: JSON.stringify(consoleErrors, null, 2),
        contentType: 'application/json',
      });
      await testInfo.attach('avif-startup-console-warning.json', {
        body: JSON.stringify(consoleWarnings, null, 2),
        contentType: 'application/json',
      });
      expect(
        consoleErrors.filter(
          ({ text, url }) =>
            text === 'Failed to load resource: net::ERR_FAILED' && matchingEncoderPath.test(new URL(url).pathname)
        ),
        'the prewarm and first user-save request are the only two failed encoder resources'
      ).toHaveLength(2);
      expect(
        consoleErrors.filter(
          ({ text, url }) =>
            text.startsWith('Failed to save file: TypeError: Failed to fetch') &&
            isAvifSaveFailurePath(new URL(url).pathname)
        ),
        'the failed first Save must emit the exact application error, relayed by Vite or direct'
      ).toHaveLength(1);
      expect(consoleErrors, 'no other console error is expected in this fault test').toHaveLength(3);
    } finally {
      releaseFirstRequest();
    }
  });
});
