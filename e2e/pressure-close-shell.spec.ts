import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Locator, type Page, type TestInfo } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { INTEGRATION_TEST_TIMEOUT_MS } from './export/helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * PEWORK-581: the way through the memory limit as a user takes it. The active photo's neighbour cannot be admitted, so the
 * dirty active photo is discarded on its own button, and the parked one is opened again once there is memory.
 *
 * As in `second-photo-open-workflow.spec.ts`, the admission module is replaced and the ledger is in memory: the second photo's
 * bitmap is the only thing charged to it. What is allocated is what the page creates, not what the browser holds.
 */
const ADMISSION = `
import { admitPngOpen } from '/src/engine/memory/open-admission.ts';
import { getWorkspaceLedger } from '/src/contexts/open-admission-gate.ts';
export const hasSecondPhotoOpenAdmission = () => getWorkspaceLedger() !== null;
export const isSecondPhotoOpenFeatureEnabled = () => true;
export async function reserveSecondPhotoOpen(file) {
  const ledger = getWorkspaceLedger();
  const header = new Uint8Array(await file.slice(0, 33).arrayBuffer());
  return { ...admitPngOpen(header, ledger, { peakExtraBytes: 0 }), isCurrent: () => true };
}
`;

const SIDE = 64;
const PHOTO_BYTES = SIDE * SIDE * 4;
/** Showing a photo of the same size is estimated at six of its surfaces, from the shell or from a neighbour. */
const SHOWING_BYTES = 6 * PHOTO_BYTES;

type TestWindow = Window & {
  __heldMemory?: { fail(): void };
  __allocations?: string[];
};

async function pixels(page: Page): Promise<{ width: number; height: number; rgba: number[] }> {
  return getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    return { width: canvas.width, height: canvas.height, rgba: Array.from(data) };
  });
}

async function settledPixels(page: Page) {
  let previous = await pixels(page);
  await expect
    .poll(async () => {
      const next = await pixels(page);
      const same = next.rgba.join() === previous.rgba.join();
      previous = next;
      return same;
    })
    .toBe(true);
  return previous;
}

/** Takes every byte the ledger still has. */
async function holdMemory(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const at = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const { getWorkspaceLedger } = await import(at('/src/contexts/open-admission-gate.ts'));
    const ledger = getWorkspaceLedger();
    const held = ledger.tryReserve(0, ledger.snapshot().availableBytes);
    if (!held.ok) throw new Error('The test ledger could not be exhausted');
    (window as TestWindow).__heldMemory = held.reservation;
  });
}

async function returnMemory(page: Page): Promise<void> {
  await page.evaluate(() => (window as TestWindow).__heldMemory!.fail());
}

/** Records every surface of at least the photo's size that the page sizes or creates from now on. */
async function watchAllocations(page: Page): Promise<void> {
  await page.evaluate((side) => {
    const log: string[] = [];
    (window as TestWindow).__allocations = log;
    const least = (side * window.devicePixelRatio) ** 2;
    const note = (kind: string, width: number, height: number) => {
      if (width * height >= least) log.push(`${kind} ${width}x${height}`);
    };
    for (const [prototype, kind] of [
      [HTMLCanvasElement.prototype, 'canvas'],
      [OffscreenCanvas.prototype, 'offscreen'],
    ] as const) {
      for (const dimension of ['width', 'height'] as const) {
        const native = Object.getOwnPropertyDescriptor(prototype, dimension)!;
        Object.defineProperty(prototype, dimension, {
          ...native,
          set(this: HTMLCanvasElement, value: number) {
            native.set!.call(this, value);
            note(`${kind}[${this.dataset?.testid ?? ''}]`, this.width, this.height);
          },
        });
      }
    }
    window.OffscreenCanvas = new Proxy(OffscreenCanvas, {
      construct(target, args, newTarget) {
        const canvas = Reflect.construct(target, args, newTarget) as OffscreenCanvas;
        note('new offscreen', canvas.width, canvas.height);
        return canvas;
      },
    });
    const createBitmap = window.createImageBitmap;
    window.createImageBitmap = async (...args: unknown[]) => {
      const bitmap = await (createBitmap as (...input: unknown[]) => Promise<ImageBitmap>)(...args);
      note('bitmap', bitmap.width, bitmap.height);
      return bitmap;
    };
  }, SIDE);
}

const allocations = (page: Page) => page.evaluate(() => (window as TestWindow).__allocations!);

async function createPhotos(testInfo: TestInfo): Promise<{ first: string; second: string }> {
  const root = testInfo.outputPath('photos');
  await mkdir(root, { recursive: true });
  const first = path.join(root, 'first.png');
  const second = path.join(root, 'second.png');
  await copyFile(path.join(testInfo.config.rootDir, 'fixtures/split-half-red-blue.png'), first);
  await sharp(first).negate({ alpha: false }).png().toFile(second);
  return { first, second };
}

async function drawStroke(page: Page, color: string, verticalPosition: number): Promise<void> {
  const canvas = getWorkspaceCanvas(page);
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, color, true);
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * verticalPosition);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * verticalPosition, { steps: 8 });
  await page.mouse.up();
}

const layerNames = (page: Page) => page.getByTestId('layers-list').getByTestId('layer-name').allTextContents();

/**
 * A dirty first photo is live, a second is parked behind it with two layers of its own, one of them undone. The ledger has
 * room for what showing a photo takes, and it is all held elsewhere.
 */
async function setUp(page: Page, testInfo: TestInfo) {
  await page.route('**/src/contexts/second-photo-open-admission.ts*', (route) =>
    route.fulfill({ status: 200, contentType: 'text/javascript', body: ADMISSION })
  );
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await page.evaluate(async (bytes) => {
    const at = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const [{ setExportMemoryPolicy }, { WorkspaceMemoryLedger }] = await Promise.all([
      import(at('/src/contexts/export-memory-gate.ts')),
      import(at('/src/engine/memory/architecture-workspace-memory-ledger.ts')),
    ]);
    setExportMemoryPolicy({
      ledger: new WorkspaceMemoryLedger(bytes),
      canvasCopies: 1,
      encoderCopies: 0,
      qualified: true,
    });
  }, PHOTO_BYTES + SHOWING_BYTES);
  const photos = await createPhotos(testInfo);

  const open = async (testId: string, file: string) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId(testId).click();
    await (await chooser).setFiles(file);
  };
  await open('header-file-open-button', photos.first);
  await expect(getUndoButton(page)).toBeDisabled();
  // The canvas may still be moving into place under the photo just opened, and a drag then draws nothing.
  await settledPixels(page);
  await drawStroke(page, '#ff0000', 0.5);
  await expect(getUndoButton(page)).toBeEnabled();
  const dirtyFirst = await settledPixels(page);

  await open('header-file-add-photo-button', photos.second);
  await expect(page.getByRole('tab')).toHaveCount(2);
  await expect(getUndoButton(page)).toBeDisabled();
  const opened = await settledPixels(page);
  await drawStroke(page, '#00ff00', 0.25);
  const oneStroke = await settledPixels(page);
  await drawStroke(page, '#ffff00', 0.75);
  const twoStrokes = await settledPixels(page);
  const layersWithTwo = await layerNames(page);
  await getUndoButton(page).click();
  await expect.poll(async () => (await pixels(page)).rgba).toEqual(oneStroke.rgba);
  const layers = await layerNames(page);
  expect(twoStrokes.rgba).not.toEqual(oneStroke.rgba);

  await page.getByRole('tab', { name: /^first\.png/ }).click();
  await expect.poll(async () => (await pixels(page)).rgba).toEqual(dirtyFirst.rgba);
  await holdMemory(page);
  return { opened, oneStroke, twoStrokes, layers, layersWithTwo, dirtyFirst };
}

/** Walks the page's tab order until `target` has the focus. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let presses = 0; presses < 80; presses += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  await expect(target).toBeFocused();
}

const focusedTag = (page: Page) => page.evaluate(() => document.activeElement?.tagName);

/** The whole control is on screen with nothing over either end of it, such as the docked panel. */
async function expectUncovered(control: Locator): Promise<void> {
  await expect(control).toBeInViewport({ ratio: 1 });
  const uncovered = await control.evaluate((element) => {
    const { left, right, top, height } = element.getBoundingClientRect();
    return [left + 8, (left + right) / 2, right - 8].every((x) =>
      element.contains(document.elementFromPoint(x, top + height / 2))
    );
  });
  expect(uncovered).toBe(true);
}

async function expectReachableByTouch(page: Page, control: Locator): Promise<void> {
  await expectUncovered(control);
  expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

const WAYS = [
  { name: 'by keyboard alone on a desktop', viewport: { width: 1280, height: 800 }, touch: false },
  { name: 'by touch at 744px', viewport: { width: 744, height: 1133 }, touch: true },
  { name: 'by touch at 1024px', viewport: { width: 1024, height: 768 }, touch: true },
] as const;

for (const way of WAYS) {
  test.describe(`closing the active photo at the memory limit ${way.name}`, () => {
    test.use({ hasTouch: way.touch, deviceScaleFactor: 1 });

    test('discards it on request, allocates nothing, and opens the other photo intact later', async ({
      page,
    }, testInfo) => {
      test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
      await page.setViewportSize({ width: 1280, height: 800 });
      const before = await setUp(page, testInfo);
      await page.setViewportSize(way.viewport);

      const first = page.getByRole('tab', { name: /^first\.png/ });
      const second = page.getByRole('tab', { name: /^second\.png/ });
      const press = async (target: Locator) => {
        if (way.touch) return target.tap();
        await tabTo(page, target);
        await page.keyboard.press('Enter');
      };

      // The plain close is refused and discards nothing.
      if (way.touch) await first.tap();
      else await tabTo(page, first);
      await press(page.getByRole('button', { name: 'Close first.png and discard unsaved changes' }));
      const offer = page.getByRole('button', {
        name: 'Discard changes to "first.png" and close without opening another photo',
      });
      await expect(offer).toBeVisible();
      await expect(page.getByRole('alert')).toContainText(
        'Not enough memory to open "second.png". "first.png" is still open.'
      );
      await expect(page.getByRole('tab')).toHaveCount(2);
      await expect(first).toHaveAttribute('aria-selected', 'true');
      if (way.touch) await expectReachableByTouch(page, offer);
      else await expectUncovered(offer);
      await page.screenshot({ path: testInfo.outputPath('offer.png') });

      await watchAllocations(page);
      await press(offer);
      const heading = page.getByRole('heading', { name: 'No photo is active' });
      await expect(heading).toBeVisible();
      await expect(heading).toBeFocused();
      await expect(page.getByRole('tab')).toHaveCount(1);
      await expect(second).toHaveAttribute('aria-selected', 'false');
      await expect(offer).toHaveCount(0);
      // Two frames, so that anything drawn for the shell has been drawn.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          })
      );
      expect(await allocations(page)).toEqual([]);

      // With the memory still held the activation is refused and the photo stays listed.
      await press(second);
      await expect(page.getByRole('alert')).toHaveText(
        'Not enough memory to open "second.png". Close another photo or wait for an export to finish.'
      );
      await expect(page.getByRole('tab')).toHaveCount(1);
      await expect(heading).toBeVisible();
      expect(await allocations(page)).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath('denied.png') });

      await returnMemory(page);
      // Nothing opens by itself.
      await page.waitForTimeout(300);
      await expect(heading).toBeVisible();
      await press(second);
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      await expect(heading).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect.poll(() => focusedTag(page)).not.toBe('BODY');
      // The same meter sees the photo put on screen, so its silence above says something.
      expect((await allocations(page)).length).toBeGreaterThan(0);

      // The history and layers are read with the desktop's controls, at any width the photo was opened at.
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect.poll(async () => (await pixels(page)).rgba).toEqual(before.oneStroke.rgba);
      expect(await pixels(page)).toEqual(before.oneStroke);
      expect(await layerNames(page)).toEqual(before.layers);
      await expect(getUndoButton(page)).toBeEnabled();
      await expect(getRedoButton(page)).toBeEnabled();
      await getRedoButton(page).click();
      await expect.poll(async () => (await pixels(page)).rgba).toEqual(before.twoStrokes.rgba);
      expect(await layerNames(page)).toEqual(before.layersWithTwo);
      await getUndoButton(page).click();
      await expect.poll(async () => (await pixels(page)).rgba).toEqual(before.oneStroke.rgba);
      await getUndoButton(page).click();
      await expect.poll(async () => (await pixels(page)).rgba).toEqual(before.opened.rgba);
    });
  });
}
