import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getUndoButton } from './helpers/history-helpers';
import { INTEGRATION_TEST_TIMEOUT_MS } from './export/helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

type TestWindow = Window & {
  __secondPhotoBitmapCalls?: number;
  __secondPhotoObjectUrlCalls?: number;
  __secondPhotoExportRelease?: () => void;
  __secondPhotoExportDone?: Promise<void>;
};

/**
 * This test supplies an in-memory ledger and replaces the production admission module, bypassing its feature flag and
 * reviewed-decoder qualification. It uses the real editor, PNG header admission, static-file loader, browser decoder,
 * workspace, StoreProvider, carousel, bitmap registry and close path. The test ledger charges the final RGBA8 bitmap
 * only, so this is integration evidence, not proof of a safe decoder peak or a production qualification. The
 * production route remains default-off until that qualification exists.
 */
const TEST_ADMISSION_MODULE = `
import { admitPngOpen } from '/src/engine/memory/open-admission.ts';
import { getWorkspaceLedger, openRefusalMessage } from '/src/contexts/open-admission-gate.ts';
import { PNG_HEADER_BYTES } from '/src/engine/memory/png-open-preflight.ts';

export function hasSecondPhotoOpenAdmission() {
  return isSecondPhotoOpenFeatureEnabled() && getWorkspaceLedger() !== null;
}

export function isSecondPhotoOpenFeatureEnabled() {
  return new URL(window.location.href).searchParams.get('secondPhotoTest') === 'enabled';
}

export async function reserveSecondPhotoOpen(file) {
  if (!isSecondPhotoOpenFeatureEnabled()) {
    return { ok: false, reason: 'unqualified', message: 'The test feature flag is disabled.' };
  }
  const ledger = getWorkspaceLedger();
  if (!ledger) return { ok: false, reason: 'unqualified', message: 'The test workspace ledger is unavailable.' };
  const header = new Uint8Array(await file.slice(0, PNG_HEADER_BYTES).arrayBuffer());
  const result = admitPngOpen(header, ledger, { peakExtraBytes: 0 });
  return result.ok
    ? { ...result, isCurrent: () => getWorkspaceLedger() === ledger }
    : { ...result, message: openRefusalMessage(result, file.name) };
}
`;

async function canvasDataUrl(page: Page): Promise<string> {
  return getWorkspaceCanvas(page).evaluate((canvas) => (canvas as HTMLCanvasElement).toDataURL('image/png'));
}

async function settledCanvasDataUrl(page: Page): Promise<string> {
  let previous = await canvasDataUrl(page);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await page.waitForTimeout(100);
    const next = await canvasDataUrl(page);
    if (next === previous) return next;
    previous = next;
  }
  throw new Error('The active document canvas did not settle to identical reads');
}

async function ledgerAvailableBytes(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const moduleUrl = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const { getWorkspaceLedger } = await import(moduleUrl('/src/contexts/open-admission-gate.ts'));
    const ledger = getWorkspaceLedger();
    if (!ledger) throw new Error('The test ledger is not installed');
    return ledger.snapshot().availableBytes;
  });
}

async function bitmapDecodeCalls(page: Page): Promise<number> {
  return page.evaluate(() => (window as TestWindow).__secondPhotoBitmapCalls ?? 0);
}

async function imageObjectUrlCalls(page: Page): Promise<number> {
  return page.evaluate(() => (window as TestWindow).__secondPhotoObjectUrlCalls ?? 0);
}

async function watchImageDecodeBoundaries(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = window as TestWindow;
    state.__secondPhotoBitmapCalls = 0;
    state.__secondPhotoObjectUrlCalls = 0;
    const originalBitmap = globalThis.createImageBitmap;
    const originalCreateUrl = URL.createObjectURL;
    globalThis.createImageBitmap = new Proxy(originalBitmap, {
      apply(target, thisArg, args) {
        state.__secondPhotoBitmapCalls = (state.__secondPhotoBitmapCalls ?? 0) + 1;
        return Reflect.apply(target, thisArg, args);
      },
    });
    URL.createObjectURL = new Proxy(originalCreateUrl, {
      apply(target, thisArg, args) {
        state.__secondPhotoObjectUrlCalls = (state.__secondPhotoObjectUrlCalls ?? 0) + 1;
        return Reflect.apply(target, thisArg, args);
      },
    });
  });
}

async function holdPngExport(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const moduleUrl = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const { getExportMemoryPolicy, withExportMemory } = await import(moduleUrl('/src/contexts/export-memory-gate.ts'));
    const policy = getExportMemoryPolicy();
    if (!policy) throw new Error('The test export policy is not installed');
    const state = window as TestWindow;
    const pending = new Promise<void>((resolve) => {
      state.__secondPhotoExportRelease = resolve;
    });
    state.__secondPhotoExportDone = withExportMemory(policy, { width: 64, height: 64 }, () => pending, {
      format: 'image/png',
    });
    return policy.ledger.snapshot().availableBytes;
  });
}

async function drainPngExport(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const state = window as TestWindow;
    if (!state.__secondPhotoExportRelease || !state.__secondPhotoExportDone) {
      throw new Error('The held PNG export is missing');
    }
    state.__secondPhotoExportRelease();
    await state.__secondPhotoExportDone;
    delete state.__secondPhotoExportRelease;
    delete state.__secondPhotoExportDone;
  });
}

async function openFirstPhoto(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooser).setFiles(filePath);
  await expect(getUndoButton(page)).toBeDisabled();
}

async function addSecondPhoto(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  const addPhoto = page.getByTestId('header-file-add-photo-button');
  await expect(addPhoto).toBeEnabled();
  await addPhoto.click();
  await (await chooser).setFiles(filePath);
  await expect(page.getByRole('tablist', { name: 'Open photos' })).toBeVisible();
  await expect(page.getByRole('tab')).toHaveCount(2);
}

test.describe('real editor second-photo opening and closing', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.route('**/src/contexts/second-photo-open-admission.ts*', (route) =>
      route.fulfill({ status: 200, contentType: 'text/javascript', body: TEST_ADMISSION_MODULE })
    );
    await page.goto('/?secondPhotoTest=enabled');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await page.evaluate(async () => {
      const moduleUrl = (modulePath: string) => new URL(modulePath, window.location.origin).href;
      const [{ setExportMemoryPolicy }, { WorkspaceMemoryLedger }] = await Promise.all([
        import(moduleUrl('/src/contexts/export-memory-gate.ts')),
        import(moduleUrl('/src/engine/memory/architecture-workspace-memory-ledger.ts')),
      ]);
      setExportMemoryPolicy({
        ledger: new WorkspaceMemoryLedger(64 * 64 * 4),
        canvasCopies: 1,
        encoderCopies: 0,
        qualified: true,
      });
    });
  });

  test('hides Add Photo when the feature flag is off', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('header-file-menu-button').click();
    await expect(page.getByTestId('header-file-add-photo-button')).toHaveCount(0);
  });

  test('opens B in the mounted editor, switches back to dirty A, then closes B and releases its charge', async ({
    page,
  }, testInfo) => {
    const pngA = path.join(testInfo.config.rootDir, 'fixtures/split-half-red-blue.png');
    const pngB = testInfo.outputPath('second-photo.png');
    await mkdir(path.dirname(pngB), { recursive: true });
    await sharp(pngA).negate({ alpha: false }).png().toFile(pngB);

    await openFirstPhoto(page, pngA);
    const cleanA = await settledCanvasDataUrl(page);
    const baselineBytes = await ledgerAvailableBytes(page);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('The first photo canvas has no visible bounds');
    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#ff0000', true);
    await canvas.evaluate((element) => {
      const target = element as HTMLCanvasElement;
      if (target.width === 0 || target.height === 0) throw new Error('The first photo canvas is empty');
    });
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.5, { steps: 8 });
    await page.mouse.up();
    await expect(getUndoButton(page)).toBeEnabled();
    const dirtyA = await settledCanvasDataUrl(page);
    expect(dirtyA, 'drawing on A must change its canvas').not.toBe(cleanA);

    await watchImageDecodeBoundaries(page);
    expect(await holdPngExport(page)).toBe(0);
    const refusedChooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    const refusedAddPhoto = page.getByTestId('header-file-add-photo-button');
    await expect(refusedAddPhoto).toBeEnabled();
    await refusedAddPhoto.click();
    await (await refusedChooser).setFiles(pngB);
    await expect(page.getByRole('status')).toContainText('not enough memory');
    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyA);
    await expect(getUndoButton(page)).toBeEnabled();
    expect(await imageObjectUrlCalls(page), 'refusal should happen before the native Image loader starts').toBe(0);
    expect(await bitmapDecodeCalls(page), 'refusal should happen before ImageBitmap conversion').toBe(0);
    expect(await ledgerAvailableBytes(page)).toBe(0);

    await drainPngExport(page);
    await expect.poll(() => ledgerAvailableBytes(page)).toBe(baselineBytes);

    await addSecondPhoto(page, pngB);
    expect(await bitmapDecodeCalls(page), 'an admitted second photo should reach browser decode').toBeGreaterThan(0);
    expect(
      await imageObjectUrlCalls(page),
      'an admitted photo should use the existing native PNG loader'
    ).toBeGreaterThan(0);
    const tabs = page.getByRole('tab');
    const photoBPixels = await settledCanvasDataUrl(page);
    expect(photoBPixels, 'the second PNG must show its own distinct pixels').not.toBe(cleanA);
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => canvasDataUrl(page)).toBe(photoBPixels);
    expect(await ledgerAvailableBytes(page)).toBeLessThan(baselineBytes);

    await tabs.nth(0).click();
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyA);

    await tabs.nth(1).click();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => canvasDataUrl(page)).toBe(photoBPixels);
    await page.getByRole('button', { name: 'Close second-photo.png' }).click();

    await expect(page.getByRole('tablist', { name: 'Open photos' })).toHaveCount(0);
    await expect.poll(() => canvasDataUrl(page)).toBe(dirtyA);
    await expect(getUndoButton(page)).toBeEnabled();
    await expect.poll(() => ledgerAvailableBytes(page)).toBe(baselineBytes);
  });
});
