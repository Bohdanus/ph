import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Locator, type Page, type TestInfo } from './fixtures/extended-test';
import { installBitmapProducerOracle, type BitmapOracleWindow } from './helpers/bitmap-producer-oracle';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { INTEGRATION_TEST_TIMEOUT_MS } from './export/helpers';
import { clickToolButton, openToolFlyoutViaRightClick, selectFromFlyout } from './helpers/toolbar-helpers';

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
  __releaseFrames?: () => void;
  __allocations?: string[];
  __allocationCheckpoint?: number;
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

const memoryState = (page: Page) =>
  page.evaluate(async () => {
    const at = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const { getWorkspaceLedger } = await import(at('/src/contexts/open-admission-gate.ts'));
    const { openReservations, availableBytes } = getWorkspaceLedger().snapshot();
    return { openReservations: openReservations as number, availableBytes: availableBytes as number };
  });

async function expectNoMemoryLeft(page: Page): Promise<void> {
  expect((await memoryState(page)).availableBytes).toBe(0);
}

/**
 * Takes every byte the ledger has once the switch just made has returned what it held until its paint. Taken before that,
 * there is nothing to take, and the whole of it comes free again under the test.
 */
async function holdMemory(page: Page): Promise<void> {
  await expect.poll(async () => (await memoryState(page)).openReservations).toBe(0);
  const taken = await page.evaluate(async () => {
    const at = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const { getWorkspaceLedger } = await import(at('/src/contexts/open-admission-gate.ts'));
    const ledger = getWorkspaceLedger();
    const bytes = ledger.snapshot().availableBytes;
    const held = ledger.tryReserve(0, bytes);
    if (!held.ok) throw new Error('The test ledger could not be exhausted');
    (window as TestWindow).__heldMemory = held.reservation;
    return bytes as number;
  });
  expect(taken).toBe(SHOWING_BYTES);
  await expectNoMemoryLeft(page);
}

/** Queues the page's animation frames, so that no paint it waits for arrives until `__releaseFrames`. */
async function holdFrames(page: Page): Promise<void> {
  await page.evaluate(() => {
    const queued: FrameRequestCallback[] = [];
    const native = window.requestAnimationFrame;
    window.requestAnimationFrame = (callback) => queued.push(callback);
    (window as TestWindow).__releaseFrames = () => {
      window.requestAnimationFrame = native;
      for (const callback of queued.splice(0)) native.call(window, callback);
    };
  });
}

async function returnMemory(page: Page): Promise<void> {
  await page.evaluate(() => (window as TestWindow).__heldMemory!.fail());
}

/** Records every surface of at least the photo's size that the page sizes or creates from now on. */
async function watchAllocations(page: Page): Promise<void> {
  await page.evaluate((side) => {
    const log: string[] = [];
    const oracle = (window as unknown as BitmapOracleWindow).__bitmapOracle;
    (window as TestWindow).__allocationCheckpoint = oracle.checkpoint();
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
    window.createImageBitmap = (...args: unknown[]) =>
      (createBitmap as (...input: unknown[]) => Promise<ImageBitmap>)(...args).then((bitmap) => {
        note('bitmap', bitmap.width, bitmap.height);
        return bitmap;
      });
  }, SIDE);
}

// Any bitmap start counts, even when its dimensions are unknown or its result
// has not resolved. Keep the existing size-filtered surface completion log.
const allocations = (page: Page) =>
  page.evaluate(() => {
    const oracle = (window as unknown as BitmapOracleWindow).__bitmapOracle.snapshot();
    const checkpoint = (window as TestWindow).__allocationCheckpoint!;
    return [
      ...(window as TestWindow).__allocations!,
      ...oracle.attempts
        .filter((attempt) => attempt.id > checkpoint)
        .map((attempt) => `bitmap start #${attempt.id} (${attempt.outcome})`),
    ];
  });

/** The photo whose recovery copy autosave holds, or null. */
const recoveryCopyOf = (page: Page) =>
  page.evaluate(async () => {
    const at = (modulePath: string) => new URL(modulePath, window.location.origin).href;
    const { loadAutosave } = await import(at('/src/contexts/autosave-storage.ts'));
    return ((await loadAutosave())?.metadata.fileName as string | undefined) ?? null;
  });

async function createPhotos(testInfo: TestInfo, firstName: string) {
  const root = testInfo.outputPath('photos');
  await mkdir(root, { recursive: true });
  const first = path.join(root, firstName);
  const second = path.join(root, 'second.png');
  const third = path.join(root, 'third.png');
  await copyFile(path.join(testInfo.config.rootDir, 'fixtures/split-half-red-blue.png'), first);
  await sharp(first).negate({ alpha: false }).png().toFile(second);
  await copyFile(second, third);
  return { first, second, third };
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

/** The editor on a test ledger of `budget` bytes, with the first photo open and settled. */
async function openFirst(page: Page, testInfo: TestInfo, budget: number, firstName = 'first.png') {
  await page.addInitScript(installBitmapProducerOracle);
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
  }, budget);
  const photos = await createPhotos(testInfo, firstName);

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
  return { photos, open };
}

/** Adds a photo and waits until it is the one on screen. */
async function addPhoto(
  page: Page,
  open: (testId: string, file: string) => Promise<void>,
  file: string,
  count: number
) {
  await open('header-file-add-photo-button', file);
  await expect(page.getByRole('tab')).toHaveCount(count);
  await expect(getUndoButton(page)).toBeDisabled();
  return settledPixels(page);
}

/**
 * A dirty first photo is live, a second is parked behind it with two layers of its own, one of them undone. The ledger has
 * room for what showing a photo takes, and it is all held elsewhere.
 */
async function setUp(page: Page, testInfo: TestInfo) {
  const { photos, open } = await openFirst(page, testInfo, PHOTO_BYTES + SHOWING_BYTES);
  await drawStroke(page, '#ff0000', 0.5);
  await expect(getUndoButton(page)).toBeEnabled();
  const dirtyFirst = await settledPixels(page);

  const opened = await addPhoto(page, open, photos.second, 2);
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
async function tabTo(page: Page, target: Locator, key: 'Tab' | 'Shift+Tab' = 'Tab'): Promise<void> {
  for (let presses = 0; presses < 80; presses += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press(key);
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

test.describe('the memory a switch holds until its paint', () => {
  test.use({ deviceScaleFactor: 1 });

  test('leaves nothing to take while the paint is waited for, and all of it once it has come', async ({
    page,
  }, testInfo) => {
    test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
    await page.setViewportSize({ width: 1280, height: 800 });
    const { photos, open } = await openFirst(page, testInfo, PHOTO_BYTES + SHOWING_BYTES);
    await addPhoto(page, open, photos.second, 2);
    const first = page.getByRole('tab', { name: /^first\.png/ });

    await holdFrames(page);
    await first.click();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    expect(await memoryState(page)).toEqual({ openReservations: 1, availableBytes: 0 });

    await page.evaluate(() => (window as TestWindow).__releaseFrames!());
    await expect.poll(() => memoryState(page)).toEqual({ openReservations: 0, availableBytes: SHOWING_BYTES });
    await holdMemory(page);
  });
});

test.describe('what is unfinished when the active photo is closed at the memory limit', () => {
  test.use({ deviceScaleFactor: 1 });

  test('a drawn crop box is named as lost, and a lasso draft keeps the photo open', async ({ page }, testInfo) => {
    test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
    await page.setViewportSize({ width: 1280, height: 800 });
    await setUp(page, testInfo);
    const canvas = getWorkspaceCanvas(page);
    const at = async (x: number, y: number) => {
      const box = (await canvas.boundingBox())!;
      return [box.x + box.width * x, box.y + box.height * y] as const;
    };
    const plain = page.getByRole('button', {
      name: 'Discard changes to "first.png" and close without opening another photo',
      exact: true,
    });
    const warned = page.getByRole('button', {
      name: 'Discard changes to "first.png" and close without opening another photo (the unfinished crop will be lost)',
    });
    const close = page.getByRole('button', { name: 'Close first.png and discard unsaved changes' });
    const first = page.getByRole('tab', { name: /^first\.png/ });

    const drawCrop = async () => {
      await clickToolButton(page, 'crop');
      await expect(page.locator('.cursor-crop')).toBeVisible();
      await page.mouse.move(...(await at(0.2, 0.2)));
      await page.mouse.down();
      await page.mouse.move(...(await at(0.7, 0.7)), { steps: 8 });
      await page.mouse.up();
    };
    await drawCrop();

    await first.hover();
    await expectNoMemoryLeft(page);
    await close.click();
    await expect(warned).toBeVisible();
    await expect(plain).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('crop-offer.png') });

    // The offer stays open and follows the tool: another one drops the box, and a new box is named again.
    await page.keyboard.press('z');
    await expect(plain).toBeVisible();
    await expect(warned).toHaveCount(0);
    await drawCrop();
    await expect(warned).toBeVisible();

    await openToolFlyoutViaRightClick(page, 'freehand-lasso');
    await selectFromFlyout(page, { toolName: 'polygonal-lasso', label: 'Polygonal Lasso Tool' });
    await page.mouse.click(...(await at(0.3, 0.3)));
    await page.mouse.click(...(await at(0.6, 0.3)));
    await plain.click();
    await expect(page.getByRole('alert').filter({ hasText: 'Finish the current edit' })).toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(2);
    await expect(first).toHaveAttribute('aria-selected', 'true');
  });
});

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
      const press = async (target: Locator, key?: 'Shift+Tab') => {
        if (way.touch) return target.tap();
        await tabTo(page, target, key);
        await page.keyboard.press('Enter');
      };

      const strip = page.getByTestId('photo-carousel-root');
      const stripBefore = await strip.boundingBox();

      // The plain close is refused and discards nothing.
      await expectNoMemoryLeft(page);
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
      expect(await strip.boundingBox()).toEqual(stripBefore);
      if (way.touch) await expectReachableByTouch(page, offer);
      else await expectUncovered(offer);
      await page.screenshot({ path: testInfo.outputPath('offer.png') });

      // Autosave writes the dirty photo up to 11 s after the last change, and encoding it makes surfaces of its own.
      await expect.poll(() => recoveryCopyOf(page), { timeout: 30_000 }).toBe('first.png');
      await watchAllocations(page);
      // Notices stand above the row, so from the row the keyboard goes back to the offer.
      await press(offer, 'Shift+Tab');
      const heading = page.getByRole('heading', { name: 'No photo is active' });
      await expect(heading).toBeVisible();
      await expect(heading).toBeFocused();
      await expect(page.getByRole('tab')).toHaveCount(1);
      await expect(second).toHaveAttribute('aria-selected', 'false');
      await expect(offer).toHaveCount(0);
      // Observe two frames of the shell. This is not a causal no-start receipt.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          })
      );
      expect(await allocations(page)).toEqual([]);
      // Discarding takes the recovery copy with it: nothing is offered back after a reload.
      await expect.poll(() => recoveryCopyOf(page)).toBeNull();

      // With the memory still held the activation is refused and the photo stays listed.
      const shellStrip = await strip.boundingBox();
      // The offer has gone and the row is where it was. A narrow tablet loses the tool sheet with the photo, which lowers
      // the row, away from where the offer stood.
      if (way.viewport.width >= 768) expect(shellStrip).toEqual(stripBefore);
      else expect(shellStrip!.y).toBeGreaterThanOrEqual(stripBefore!.y);
      await press(second);
      await expect(page.getByRole('alert')).toHaveText(
        'Not enough memory to open "second.png". Wait for an export to finish, then try again.'
      );
      expect(await strip.boundingBox()).toEqual(shellStrip);
      await expect(page.getByRole('tab')).toHaveCount(1);
      await expect(heading).toBeVisible();
      expect(await allocations(page)).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath('denied.png') });

      await returnMemory(page);
      // Nothing opens by itself.
      await page.waitForTimeout(300);
      await expect(heading).toBeVisible();
      // Cover the whole refused observation window before the positive click.
      // A producer scheduled beyond it still needs an owner-bound causal receipt.
      expect(await allocations(page)).toEqual([]);
      await press(second);
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      await expect(heading).toHaveCount(0);
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect.poll(() => focusedTag(page)).not.toBe('BODY');
      // Wait for the accepted activation's reservation and observed native calls.
      await expect
        .poll(() =>
          page.evaluate(async () => {
            const at = (modulePath: string) => new URL(modulePath, window.location.origin).href;
            const { getWorkspaceLedger } = await import(at('/src/contexts/open-admission-gate.ts'));
            const { pending } = (window as unknown as BitmapOracleWindow).__bitmapOracle.snapshot();
            return { pending, reservations: getWorkspaceLedger().snapshot().openReservations as number };
          })
        )
        .toEqual({ pending: 0, reservations: 0 });
      // Positive control must see a completed image-sized surface, not merely a
      // delayed start from an unattributed earlier command.
      expect(await page.evaluate(() => (window as TestWindow).__allocations!.length)).toBeGreaterThan(0);
      const bitmapObservation = await page.evaluate(() => ({
        afterId: (window as TestWindow).__allocationCheckpoint,
        observationOnly: true,
        ...((window as unknown as BitmapOracleWindow).__bitmapOracle.snapshot()),
      }));
      await testInfo.attach('bitmap-observation.json', {
        body: JSON.stringify(bitmapObservation),
        contentType: 'application/json',
      });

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

const offerButton = (page: Page) => page.getByRole('button', { name: /without opening another photo/ });

/** Two presses at one spot, as fast as a double click or double tap. */
async function twice(page: Page, x: number, y: number, touch: boolean): Promise<void> {
  if (!touch) return page.mouse.dblclick(x, y, { delay: 40 });
  await page.touchscreen.tap(x, y);
  await page.waitForTimeout(120);
  await page.touchscreen.tap(x, y);
}

const PRESSES = [
  // A long name makes the notice as tall as it gets.
  {
    name: 'a double click at 1280px',
    viewport: { width: 1280, height: 800 },
    touch: false,
    long: '-holiday'.repeat(12),
  },
  { name: 'a double tap at 744px', viewport: { width: 744, height: 1133 }, touch: true, long: '' },
  { name: 'a double tap at 1024px', viewport: { width: 1024, height: 768 }, touch: true, long: '-holiday'.repeat(12) },
] as const;

for (const way of PRESSES) {
  test.describe(`${way.name} takes one photo only`, () => {
    test.use({ hasTouch: way.touch, deviceScaleFactor: 1 });

    test('on the offer to close without a neighbour', async ({ page }, testInfo) => {
      test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
      await page.setViewportSize({ width: 1280, height: 800 });
      const { photos, open } = await openFirst(page, testInfo, PHOTO_BYTES + SHOWING_BYTES, `first${way.long}.png`);
      await drawStroke(page, '#ff0000', 0.5);
      await expect(getUndoButton(page)).toBeEnabled();
      await addPhoto(page, open, photos.second, 2);
      // The other photo has something to lose, and its Discard is the wide button in the row.
      await drawStroke(page, '#00ff00', 0.25);
      await expect(getUndoButton(page)).toBeEnabled();
      const first = page.getByRole('tab', { name: /^first/ });
      await first.click();
      await expect(first).toHaveAttribute('aria-selected', 'true');
      await holdMemory(page);
      await page.setViewportSize(way.viewport);
      if (way.touch) await first.tap();
      else await first.hover();
      const close = page.getByRole('button', { name: /^Close first/ });
      // Where this button is, the next photo's is once the first has gone, if the row has not been moved by the notice.
      const slot = (await close.boundingBox())!;
      await expectNoMemoryLeft(page);
      if (way.touch) await close.tap();
      else await close.click();
      const offer = offerButton(page);
      await expect(offer).toBeVisible();
      const box = (await offer.boundingBox())!;
      // Without the tool sheet of a photo on screen the row stands lower on a narrow tablet.
      const lower = way.viewport.width < 768 ? 56 : 0;
      const within = (value: number, start: number, length: number) =>
        Math.min(Math.max(value, start + 4), start + length - 4);
      await twice(
        page,
        // A Discard ends where this button does and is wider, so its middle is further left.
        within(slot.x + slot.width - 30, box.x, box.width),
        within(slot.y + slot.height / 2 + lower, box.y, box.height),
        way.touch
      );
      await expect(page.getByRole('heading', { name: 'No photo is active' })).toBeVisible();
      await page.waitForTimeout(300);
      await expect(page.getByRole('tab', { name: /^second\.png/ })).toHaveCount(1);
      await expect(page.getByRole('tab')).toHaveCount(1);
    });

    test('on a close button in the row, where the next photo slides under it', async ({ page }, testInfo) => {
      test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
      await page.setViewportSize({ width: 1280, height: 800 });
      // Room for two parked photos and for showing one.
      const { photos, open } = await openFirst(page, testInfo, 2 * PHOTO_BYTES + SHOWING_BYTES);
      await addPhoto(page, open, photos.second, 2);
      await addPhoto(page, open, photos.third, 3);
      const first = page.getByRole('tab', { name: /^first/ });
      await first.click();
      await expect(first).toHaveAttribute('aria-selected', 'true');
      await page.setViewportSize(way.viewport);
      if (way.touch) await first.tap();
      else await first.hover();
      const close = page.getByRole('button', { name: /^Close first/ });
      await expect(close).toHaveCSS('opacity', '1');
      const box = (await close.boundingBox())!;
      await twice(page, box.x + box.width / 2, box.y + box.height / 2, way.touch);
      await expect(page.getByRole('tab', { name: /^first/ })).toHaveCount(0);
      await page.waitForTimeout(500);
      await expect(page.getByRole('tab')).toHaveCount(2);
    });
  });
}

test.describe('an edit that commits as the button is pressed', () => {
  test.use({ deviceScaleFactor: 1 });

  /** Leaves a layer's name being typed: it is committed, and the photo becomes unsaved, when the focus leaves. */
  async function startRename(page: Page): Promise<void> {
    await page.getByTestId('layers-list').getByTestId('layer-name').first().dblclick();
    await page.keyboard.type('renamed');
  }

  async function cleanPair(page: Page, testInfo: TestInfo) {
    await page.setViewportSize({ width: 1280, height: 800 });
    const { photos, open } = await openFirst(page, testInfo, PHOTO_BYTES + SHOWING_BYTES);
    await addPhoto(page, open, photos.second, 2);
    const first = page.getByRole('tab', { name: /^first\.png/ });
    await first.click();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect(first).not.toContainText('unsaved changes');
    return first;
  }

  async function expectNothingDiscarded(page: Page): Promise<void> {
    await expect(page.getByRole('tab', { name: /^first\.png/ })).toContainText('unsaved changes');
    await page.waitForTimeout(500);
    await expect(page.getByRole('tab')).toHaveCount(2);
    await expect.poll(() => layerNames(page)).toContain('renamed');
  }

  test('discards nothing from the offer, which then names the discard', async ({ page }, testInfo) => {
    test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
    const first = await cleanPair(page, testInfo);
    await holdMemory(page);
    await first.hover();
    await expectNoMemoryLeft(page);
    await page.getByRole('button', { name: 'Close first.png', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Close "first.png" without opening another photo' })).toBeVisible();

    await startRename(page);
    await offerButton(page).click();
    await expectNothingDiscarded(page);
    const discard = page.getByRole('button', {
      name: 'Discard changes to "first.png" and close without opening another photo',
    });
    await expect(discard).toBeVisible();
    await discard.click();
    await expect(page.getByRole('heading', { name: 'No photo is active' })).toBeVisible();
  });

  test('discards nothing from the close button in the row', async ({ page }, testInfo) => {
    test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
    const first = await cleanPair(page, testInfo);
    await startRename(page);
    await first.hover();
    await page.getByRole('button', { name: 'Close first.png', exact: true }).click();
    await expectNothingDiscarded(page);
  });
});

test('a notice leaving does not move the row, and no magnified cell lies over its button', async ({
  page,
}, testInfo) => {
  test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
  await page.setViewportSize({ width: 1280, height: 800 });
  const { photos, open } = await openFirst(page, testInfo, PHOTO_BYTES + SHOWING_BYTES);
  await addPhoto(page, open, photos.second, 2);
  const first = page.getByRole('tab', { name: /^first\.png/ });
  await first.click();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await holdMemory(page);
  const strip = page.getByTestId('photo-carousel-root');
  const stripBefore = await strip.boundingBox();
  await first.hover();
  await expectNoMemoryLeft(page);
  await page.getByRole('button', { name: 'Close first.png', exact: true }).click();
  const offer = offerButton(page);
  await expect(offer).toBeVisible();
  expect(await strip.boundingBox()).toEqual(stripBefore);
  // The pointer stays on the row for longer than magnification waits.
  await page.waitForTimeout(1200);
  await expectUncovered(offer);

  await returnMemory(page);
  await page.getByRole('tab', { name: /^second\.png/ }).click();
  await expect(page.getByRole('tab', { name: /^second\.png/ })).toHaveAttribute('aria-selected', 'true');
  await expect(offer).toHaveCount(0);
  await expect.poll(() => strip.boundingBox()).toEqual(stripBefore);
});

/** Nothing lies over any corner, edge or the middle of the element, so all of it can be read and pressed. */
async function expectWhole(element: Locator): Promise<void> {
  await expect(element).toBeInViewport({ ratio: 1 });
  const covering = await element.evaluate((node) => {
    const { left, right, top, bottom } = node.getBoundingClientRect();
    const found: string[] = [];
    for (let x = left + 3; x < right - 3; x += 8) {
      for (const y of [top + 3, (top + bottom) / 2, bottom - 3]) {
        const hit = document.elementFromPoint(x, y);
        if (!node.contains(hit)) found.push(`${Math.round(x)},${Math.round(y)} ${hit?.outerHTML.slice(0, 80)}`);
      }
    }
    return found.slice(0, 3);
  });
  expect(covering).toEqual([]);
}

/** PEWORK-1421: the panel reaches down over the photo row and its notices, and can be 640px wide on a tablet. */
for (const width of [768, 1024]) {
  test.describe(`with the panels widened as far as they go at ${width}px`, () => {
    test.use({ hasTouch: true, deviceScaleFactor: 1 });

    test('every notice, its button and the layer buttons stay whole, and the stored width is kept', async ({
      page,
    }, testInfo) => {
      test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
      await page.addInitScript(() => localStorage.setItem('panelLayout', JSON.stringify({ dockWidth: 640 })));
      await page.setViewportSize({ width: 1280, height: 800 });
      await setUp(page, testInfo);
      await page.setViewportSize({ width, height: 1024 });
      if (width < 1024) await page.getByTestId('right-panel-toggle').tap();
      const panel = page.locator('#right-panel');
      expect((await panel.boundingBox())!.width).toBe(640);

      const first = page.getByRole('tab', { name: /^first\.png/ });
      await first.tap();
      await expectNoMemoryLeft(page);
      await page.getByRole('button', { name: 'Close first.png and discard unsaved changes' }).tap();
      const offer = offerButton(page);
      await expect(offer).toBeVisible();
      // The panel does reach the offer: without that this would prove nothing.
      expect((await panel.boundingBox())!.x).toBeLessThan((await offer.boundingBox())!.x + 448);
      await expectWhole(offer);
      await expectWhole(page.getByRole('alert').locator('span'));
      // The notice does not take the layer panel's bottom row of buttons either.
      const actions = page.getByTestId('layers-action-bar').locator('button:visible, summary:visible');
      expect(await actions.count()).toBeGreaterThanOrEqual(3);
      for (const action of await actions.all()) await expectWhole(action);
      await page.screenshot({ path: testInfo.outputPath('widened-offer.png') });
      const arrange = page.getByTestId('layers-arrange-summary');
      await arrange.tap();
      await expect(page.getByRole('group', { name: 'Arrange layer commands' })).toBeVisible();
      await arrange.tap();
      await expect(page.getByRole('group', { name: 'Arrange layer commands' })).toBeHidden();

      await offer.tap();
      await expect(page.getByRole('heading', { name: 'No photo is active' })).toBeVisible();
      await page.getByRole('tab', { name: /^second\.png/ }).tap();
      const refusal = page.getByRole('alert');
      await expect(refusal).toContainText('Not enough memory to open "second.png".');
      expect((await panel.boundingBox())!.width).toBe(640);
      await expectWhole(refusal.locator('> div'));
      await page.screenshot({ path: testInfo.outputPath('widened-refusal.png') });
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('panelLayout')!).dockWidth)).toBe(640);
    });
  });
}

/** Drags a real file from outside the page and lets it go, through the browser's own drag handling. */
async function dropFile(page: Page, target: Locator, file: string): Promise<void> {
  const box = (await target.boundingBox())!;
  const session = await page.context().newCDPSession(page);
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const data = { items: [], files: [file], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
    await session.send('Input.dispatchDragEvent', { type, ...at, data });
  }
  await session.detach();
}

/**
 * Records what each file drag was told. Headless Chrome does not itself open a dropped file, so a page that stays put
 * proves nothing: what a headed browser acts on is whether the drag's default was prevented.
 */
async function watchDrags(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const log: string[] = [];
    (window as Window & { __drags?: string[] }).__drags = log;
    // Added after the app's own capture listener, so it sees what that one decided.
    window.addEventListener(
      'dragover',
      (event) => log.push(`${event.defaultPrevented ? 'held' : 'left'} ${event.dataTransfer!.dropEffect}`),
      true
    );
  });
  /** The different answers given since the last call that returned any. */
  return async () => {
    const seen = () => page.evaluate(() => (window as Window & { __drags?: string[] }).__drags!);
    await expect.poll(async () => (await seen()).length).toBeGreaterThan(0);
    return page.evaluate(() => [...new Set((window as Window & { __drags?: string[] }).__drags!.splice(0))]);
  };
}

test.describe('a file dropped outside the canvas', () => {
  test.use({ deviceScaleFactor: 1 });

  test('does not replace the editor with the file, and the canvas still takes one', async ({ page }, testInfo) => {
    test.setTimeout(INTEGRATION_TEST_TIMEOUT_MS);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const file = path.join(testInfo.config.rootDir, 'fixtures/landscape-photo.jpg');
    const dimensions = page.getByTestId('footer-dimensions');
    await expect(dimensions).toHaveText('Dimensions: 800 × 600 px');
    const address = page.url();
    const drags = await watchDrags(page);

    for (const target of [
      page.getByTestId('header-file-menu-button'),
      page.getByTestId('layers-list').getByTestId('layer-row-content').first(),
      dimensions,
    ]) {
      await dropFile(page, target, file);
      expect(await drags()).toEqual(['held none']);
      expect(page.url()).toBe(address);
      await expect(dimensions).toHaveText('Dimensions: 800 × 600 px');
    }

    await dropFile(page, getWorkspaceCanvas(page), file);
    await expect(dimensions).toHaveText('Dimensions: 960 × 640 px');
    expect(page.url()).toBe(address);
  });
});
