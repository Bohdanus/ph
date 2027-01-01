import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import {
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
  type ExportFormat,
} from './export/helpers';
import { drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup';

/**
 * PEWORK-2026 in a real browser: a second photo is accepted, but the shared memory ledger refuses the larger charge for showing it.
 * The decoder scratch and the open custody stay held, ordinary commands are refused, and "Try again" returns the reservation.
 *
 * The app, the ledger, the PNG decode and the exported bytes are real. The photo gate's test-only profile lets a development build
 * add a photo, and one method of the ledger instance the app uses, `adopt`, is wrapped to refuse new display entries larger than
 * the first one, which is A's. Every other ledger operation runs unchanged. The refusal is injected: no browser was seen to do it.
 */

const SIZE_A = 64;
/** Larger than A, so that showing it needs a larger display charge. */
const SIZE_B = 128;
const LEDGER_BUDGET_BYTES = 8 * 1024 * 1024;
const PNG_EXPORT: ExportFormat = { label: 'PNG', extension: '.png', verification: 'browser-pixels' };
const OWED_NOTICE = 'The photo was added, but the memory used to show it is not settled yet.';
const REFUSAL = 'test: no room for the larger display';

type Rgb = readonly [number, number, number];
type Photo = Readonly<{ size: number; left: Rgb; right: Rgb }>;
const PHOTO_A: Photo = { size: SIZE_A, left: [23, 167, 71], right: [179, 61, 137] };
const PHOTO_B: Photo = { size: SIZE_B, left: [211, 99, 5], right: [8, 142, 230] };
const STROKE = { y: 20, fromX: 8, toX: 30 };

type DisplayCall = { bytes: number; refused: boolean };
type Fault = { refusing: boolean; calls: DisplayCall[]; ledger: object; restore(): void };
type FaultWindow = Window & { __displayFault?: Fault };

const photoPixels = ({ size, left, right }: Photo): Buffer => {
  const data = Buffer.alloc(size * size * 4, 255);
  for (let index = 0; index < size * size; index++) data.set(index % size < size / 2 ? left : right, index * 4);
  return data;
};

async function writePhoto(testInfo: TestInfo, name: string, photo: Photo): Promise<string> {
  const filePath = testInfo.outputPath(name, `${name}.png`);
  await mkdir(path.dirname(filePath), { recursive: true });
  await sharp(photoPixels(photo), { raw: { width: photo.size, height: photo.size, channels: 4 } })
    .png()
    .toFile(filePath);
  return filePath;
}

/** The whole document raster, with its size, as one comparable string. */
const canvasRaster = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    let text = '';
    for (let index = 0; index < data.length; index += 0x8000) {
      text += String.fromCharCode(...data.subarray(index, index + 0x8000));
    }
    return `${canvas.width}x${canvas.height}:${btoa(text)}`;
  });

const rasterOf = (photo: Photo) => `${photo.size}x${photo.size}:${photoPixels(photo).toString('base64')}`;

/** Whether two rasters are the same, without printing a hundred kilobytes when they are not. */
const expectRaster = (page: Page, expected: string, message: string) =>
  expect.poll(async () => (await canvasRaster(page)) === expected, { message }).toBe(true);

const tabs = (page: Page) => page.getByRole('tablist', { name: 'Open photos' }).getByRole('tab');

async function expectHistoryEnds(page: Page, undo: boolean, redo: boolean): Promise<void> {
  await expect(getUndoButton(page)).toBeEnabled({ enabled: undo });
  await expect(getRedoButton(page)).toBeEnabled({ enabled: redo });
}

async function chooseFile(page: Page, command: 'open' | 'add-photo', filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId(`header-file-${command}-button`).click();
  await (await chooser).setFiles(filePath);
}

async function drag(page: Page, size: number, y: number): Promise<void> {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The canvas has no bounding box');
  await drawLineFromDocument(page, box, STROKE.fromX, y, STROKE.toX, y, { steps: 12 }, { width: size, height: size });
}

async function stroke(page: Page, size: number, y: number, hex: string): Promise<string> {
  const before = await canvasRaster(page);
  await clickToolButton(page, 'draw');
  await setForegroundColor(page, hex, true);
  await drag(page, size, y);
  await expect(getUndoButton(page)).toBeEnabled();
  await expect.poll(async () => (await canvasRaster(page)) !== before, { message: 'the stroke paints' }).toBe(true);
  return canvasRaster(page);
}

async function startApp(page: Page): Promise<void> {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await page.evaluate(
    async ({ budget, axis }) => {
      const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
      const { setExportMemoryPolicy } = await load('/src/contexts/export-memory-gate.ts');
      const { WorkspaceMemoryLedger } = await load('/src/engine/memory/architecture-workspace-memory-ledger.ts');
      setExportMemoryPolicy({
        ledger: new WorkspaceMemoryLedger(budget),
        canvasCopies: 1,
        encoderCopies: 0,
        qualified: true,
      });
      const { installTestOnlySecondPhotoProfile } = await load('/src/contexts/second-photo-open-admission.ts');
      const installed = installTestOnlySecondPhotoProfile({
        kind: 'test-only',
        maxWidth: axis,
        maxHeight: axis,
        maxEncodedBytes: 1024 * 1024,
      });
      if (!installed) throw new Error('This build did not take the test-only second-photo profile');
    },
    { budget: LEDGER_BUDGET_BYTES, axis: SIZE_B }
  );
}

/** Wraps `adopt` on the ledger instance the app uses. It records every display entry and, while told to, refuses larger ones. */
async function watchDisplayCharges(page: Page, refusing: boolean): Promise<void> {
  await page.evaluate(
    async ({ refuse, reason }) => {
      const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
      const { getWorkspaceLedger } = await load('/src/contexts/open-admission-gate.ts');
      const { LedgerError } = await load('/src/engine/memory/architecture-workspace-memory-ledger.ts');
      const ledger = getWorkspaceLedger();
      const adopt = ledger.adopt;
      let first = 0;
      const fault: Fault = {
        refusing: refuse,
        calls: [],
        ledger,
        restore: () => void delete ledger.adopt,
      };
      ledger.adopt = function (this: unknown, identity: unknown, bytes: number) {
        if (typeof identity === 'string' && identity.startsWith('outgoing-display:')) {
          first ||= bytes;
          const refused = fault.refusing && bytes > first;
          fault.calls.push({ bytes, refused });
          if (refused) throw new LedgerError('over-budget', reason);
        }
        return adopt.call(this, identity, bytes);
      };
      (window as FaultWindow).__displayFault = fault;
    },
    { refuse: refusing, reason: REFUSAL }
  );
}

const displayCalls = (page: Page) => page.evaluate(() => (window as FaultWindow).__displayFault!.calls.slice());

/** The page's own custody answers. Only reads: `memoryUnconfirmed` and `retryUnsettledMemory` retry, and are not asked. */
const custody = (page: Page) =>
  page.evaluate(async () => {
    const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
    const { pageView } = await load('/src/contexts/open-physical-scope.ts');
    const view = pageView();
    return {
      debt: view.hasUnsettledMemory() as boolean,
      held: view.holdsPage() as boolean,
      decoding: view.decoding() as string | null,
      releasing: view.releaseExecuting() as boolean,
    };
  });

const ledgerState = (page: Page) =>
  page.evaluate(async () => {
    const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
    const { getWorkspaceLedger } = await load('/src/contexts/open-admission-gate.ts');
    const ledger = getWorkspaceLedger();
    const state = ledger.snapshot();
    return {
      sameLedger: ledger === (window as FaultWindow).__displayFault!.ledger,
      openReservations: state.openReservations as number,
      unmaterializedBytes: state.unmaterializedBytes as number,
      headroomBytes: state.headroomBytes as number,
      cancelledBytes: state.cancelledBytes as number,
      liveBytes: state.liveBytes as number,
      liveAllocations: state.liveAllocations as number,
    };
  });

/** The identity of every open photo, and of the one on screen, from the workspace the React tree holds. */
const workspaceIdentities = (page: Page) =>
  page.evaluate(() => {
    const root = document.getElementById('root')!;
    const key = Object.keys(root).find((name) => name.startsWith('__reactContainer$'))!;
    type Session = { id: string; data: { documentId: string } };
    type Facade = { workspace: { getSnapshot(): { activeId: string; sessions: Session[] } } };
    type Fiber = { memoizedProps?: { value?: unknown }; child: Fiber | null; sibling: Fiber | null };
    const find = (fiber: Fiber | null): Facade | null => {
      for (let node = fiber; node; node = node.sibling) {
        const value = node.memoizedProps?.value;
        if (value && typeof value === 'object' && 'activateFromShell' in value) return value as unknown as Facade;
        const inner = find(node.child);
        if (inner) return inner;
      }
      return null;
    };
    const facade = find((root as unknown as Record<string, Fiber>)[key]!);
    if (!facade) throw new Error('The workspace was not found in the React tree');
    const { activeId, sessions } = facade.workspace.getSnapshot();
    return {
      active: sessions.find((session) => session.id === activeId)!.data.documentId,
      all: sessions.map((session) => session.data.documentId),
    };
  });

/** Counts the browser calls that make a new bitmap, surface or encoded file. */
function countProducers(): void {
  const counts = { bitmaps: 0, offscreens: 0, encodes: 0, canvases: 0, decodes: 0, urls: 0 };
  (window as unknown as { __producers: typeof counts }).__producers = counts;
  const createElement = document.createElement;
  document.createElement = function (this: Document, ...args: Parameters<typeof createElement>) {
    if (String(args[0]).toLowerCase() === 'canvas') counts.canvases += 1;
    return createElement.apply(this, args);
  } as typeof document.createElement;
  const transfer = OffscreenCanvas.prototype.transferToImageBitmap;
  OffscreenCanvas.prototype.transferToImageBitmap = function () {
    counts.bitmaps += 1;
    return transfer.call(this);
  };
  const decode = HTMLImageElement.prototype.decode;
  HTMLImageElement.prototype.decode = function () {
    counts.decodes += 1;
    return decode.call(this);
  };
  const createUrl = URL.createObjectURL;
  URL.createObjectURL = (object) => {
    counts.urls += 1;
    return createUrl.call(URL, object);
  };
  const createBitmap = window.createImageBitmap;
  window.createImageBitmap = function (...args: unknown[]) {
    counts.bitmaps += 1;
    return Reflect.apply(createBitmap, window, args) as Promise<ImageBitmap>;
  } as typeof window.createImageBitmap;
  window.OffscreenCanvas = new Proxy(OffscreenCanvas, {
    construct(target, args, newTarget) {
      counts.offscreens += 1;
      return Reflect.construct(target, args, newTarget) as OffscreenCanvas;
    },
  });
  const toBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (...args) {
    counts.encodes += 1;
    toBlob.apply(this, args);
  };
  const convertToBlob = OffscreenCanvas.prototype.convertToBlob;
  OffscreenCanvas.prototype.convertToBlob = function (...args) {
    counts.encodes += 1;
    return convertToBlob.apply(this, args);
  };
}

/** Counts the presses that reach the workspace, so that a refused drag is known to have been delivered. */
const watchPresses = (page: Page) =>
  page.evaluate(() => {
    const host = window as unknown as { __presses: number };
    host.__presses = 0;
    document.addEventListener(
      'pointerdown',
      (event) => {
        if ((event.target as Element).closest('[data-testid="canvas-gesture-root"]')) host.__presses += 1;
      },
      true
    );
  });
const presses = (page: Page) => page.evaluate(() => (window as unknown as { __presses: number }).__presses);

const producers = (page: Page) =>
  page.evaluate(() => ({ ...(window as unknown as { __producers: Record<string, number> }).__producers }));

/** Saves through the dialog and decodes the downloaded file outside the browser. */
async function exportRaster(page: Page, testInfo: TestInfo, name: string): Promise<string> {
  await openSaveDialog(page);
  await fillSaveDialog(page, name, PNG_EXPORT.label);
  const download = await submitSaveDialogForDownload(page, PNG_EXPORT);
  const savedPath = testInfo.outputPath(`${name}.png`);
  await download.saveAs(savedPath);
  const bytes = await readFile(savedPath);
  expect(bytes.subarray(0, 8).toString('hex'), 'the PNG signature').toBe('89504e470d0a1a0a');
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect(info.channels).toBe(4);
  return `${info.width}x${info.height}:${data.toString('base64')}`;
}

/** The autosave record of the document on screen, if one is stored. */
const storedRecovery = (page: Page) =>
  page.evaluate(async () => {
    // Reading must not make the store it looks for: an upgrade means the app has not made it yet, and is given up.
    const db = await new Promise<IDBDatabase | null>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave');
      request.onupgradeneeded = () => request.transaction!.abort();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => (request.error?.name === 'AbortError' ? resolve(null) : reject(request.error));
    });
    if (!db) return null;
    try {
      const record = await new Promise<{ metadata: { documentId: string; historyIndex: number } } | null>(
        (resolve, reject) => {
          const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
          request.onsuccess = () => resolve(request.result ?? null);
          request.onerror = () => reject(request.error);
        }
      );
      return record && { documentId: record.metadata.documentId, historyIndex: record.metadata.historyIndex };
    } finally {
      db.close();
    }
  });

/** Opens A, strokes it so that it is dirty, and returns its edited raster. */
async function openStrokedA(page: Page, testInfo: TestInfo): Promise<string> {
  await chooseFile(page, 'open', await writePhoto(testInfo, 'a', PHOTO_A));
  await expectRaster(page, rasterOf(PHOTO_A), 'A opens with the pixels of its file');
  return stroke(page, SIZE_A, STROKE.y, '#ff0000');
}

test.describe('a second photo whose display the ledger will not charge', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(countProducers);
    await startApp(page);
  });

  test('healthy control: B is added, its larger display is charged, and nothing is owed', async ({
    page,
  }, testInfo) => {
    await openStrokedA(page, testInfo);
    await watchDisplayCharges(page, false);
    await chooseFile(page, 'add-photo', await writePhoto(testInfo, 'b', PHOTO_B));
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
    await expectRaster(page, rasterOf(PHOTO_B), 'B opens with the pixels of its file');
    await expect.poll(async () => (await ledgerState(page)).openReservations).toBe(0);
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);

    const calls = await displayCalls(page);
    const charged = await ledgerState(page);
    expect(calls.every(({ refused }) => !refused)).toBe(true);
    expect(calls.at(-1)!.bytes, 'showing B is charged more than showing A').toBeGreaterThan(calls[0]!.bytes);
    expect(charged).toMatchObject({
      openReservations: 0,
      unmaterializedBytes: 0,
      headroomBytes: 0,
      cancelledBytes: 0,
    });
    await expect.poll(() => custody(page)).toEqual({ debt: false, held: false, decoding: null, releasing: false });

    // The drag, the Save and the counters the refusal case relies on all do something when nothing is owed.
    const before = await producers(page);
    await watchPresses(page);
    const strokedB = await stroke(page, SIZE_B, STROKE.y, '#00ff00');
    expect(await presses(page)).toBeGreaterThan(0);
    expect((await exportRaster(page, testInfo, 'control-b')) === strokedB).toBe(true);
    const after = await producers(page);
    expect(after).not.toEqual(before);
    await tabs(page).nth(0).click();
    await expect(tabs(page).nth(0)).toHaveAttribute('aria-selected', 'true');
  });

  test('refused growth keeps B and its custody, refuses commands, and Try again settles it once', async ({
    page,
  }, testInfo) => {
    const editedA = await openStrokedA(page, testInfo);
    await watchDisplayCharges(page, true);
    // The app reports the refused release once, and the refused Save once. Only those two reports are taken here: any other
    // console error still reaches the console and fails the test.
    await page.evaluate((reason) => {
      const host = window as unknown as { __releaseReports: number; __saveReports: number };
      host.__releaseReports = 0;
      host.__saveReports = 0;
      const report = console.error.bind(console);
      console.error = (...args: unknown[]) => {
        const error = args[1] as { name?: string; message?: string } | undefined;
        const expected =
          args[0] === 'Decoder scratch stays charged: its release failed' &&
          error?.name === 'DisplayNotChargedError' &&
          String(error.message).includes(reason);
        if (expected) host.__releaseReports += 1;
        else if (args[0] === 'Failed to save file:' && String(error?.message).startsWith('Save refused:'))
          host.__saveReports += 1;
        else report(...args);
      };
    }, REFUSAL);
    const releaseReports = () =>
      page.evaluate(() => (window as unknown as { __releaseReports: number }).__releaseReports);
    const saveReports = () => page.evaluate(() => (window as unknown as { __saveReports: number }).__saveReports);
    let downloads = 0;
    page.on('download', () => (downloads += 1));
    try {
      await chooseFile(page, 'add-photo', await writePhoto(testInfo, 'b', PHOTO_B));
      await expect(page.getByRole('status').filter({ hasText: OWED_NOTICE })).toBeVisible();
      const retry = page.getByRole('button', { name: 'Try again' });
      await expect(retry).toBeVisible();

      // B was accepted: it is the second tab, on screen with its own pixels and no history of its own.
      await expect(tabs(page)).toHaveCount(2);
      await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
      await expectRaster(page, rasterOf(PHOTO_B), 'B shows its file while its display is owed');
      await expectHistoryEnds(page, false, false);
      await expect(tabs(page).nth(0)).toHaveAccessibleName('a.png unsaved changes');
      await expect(tabs(page).nth(1)).toHaveAccessibleName('b.png');
      const identities = await workspaceIdentities(page);
      expect(identities.active).toBe(identities.all[1]);

      const refusal = await displayCalls(page);
      const owed = await ledgerState(page);
      // One release attempt asks for the larger charge twice, before and after lending the scratch's room, and then puts
      // back the charge it had. The add makes one attempt, and its operation retries it once on ending.
      const [held, larger] = [refusal[0]!.bytes, refusal[1]!.bytes];
      expect(larger).toBeGreaterThan(held);
      const attempt = [
        { bytes: larger, refused: true },
        { bytes: larger, refused: true },
        { bytes: held, refused: false },
      ];
      expect(refusal).toEqual([{ bytes: held, refused: false }, ...attempt, ...attempt]);
      expect(await releaseReports(), 'the refusal is reported once, however often it repeats').toBe(1);
      expect(owed).toMatchObject({ sameLedger: true, openReservations: 1 });
      const custodyOwed = await custody(page);
      expect(custodyOwed).toMatchObject({ debt: true, held: true, releasing: false });

      // Delayed ordinary commands, once the add is long over. Add Photo leaves the Move tool, whose first hover makes a
      // one-pixel canvas that it then keeps: that is made before counting.
      await page.waitForTimeout(1500);
      const box = (await getWorkspaceCanvas(page).boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(500);
      const before = await producers(page);

      // The Brush cannot even be picked, and a real-pointer drag on the canvas changes nothing.
      await watchPresses(page);
      await clickToolButton(page, 'draw');
      await expect(page.getByTestId('tool-button-draw')).toHaveAttribute('aria-pressed', 'false');
      await expect(page.getByTestId('tool-button-reposition')).toHaveAttribute('aria-pressed', 'true');
      await drag(page, SIZE_B, STROKE.y);
      expect(await presses(page), 'the refused drag reached the canvas').toBeGreaterThan(0);
      await page.waitForTimeout(500);
      await expectRaster(page, rasterOf(PHOTO_B), 'the refused drag leaves B');
      await expectHistoryEnds(page, false, false);

      await page.getByTestId('header-file-menu-button').click();
      await page.getByTestId('header-file-save-button').click();
      await page.getByTestId('save-dialog-submit-button').click();
      await expect.poll(saveReports, { message: 'the Save is refused, and said so' }).toBe(1);
      await page.waitForTimeout(1000);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('save-dialog-submit-button')).toHaveCount(0);
      expect(downloads, 'nothing is downloaded while the display is owed').toBe(0);

      await tabs(page).nth(0).click();
      await page.waitForTimeout(1000);
      await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
      await expectRaster(page, rasterOf(PHOTO_B), 'the refused switch leaves B on screen');
      await expectHistoryEnds(page, false, false);

      const after = await producers(page);
      const stillOwed = await ledgerState(page);
      const laterCalls = (await displayCalls(page)).slice(refusal.length);
      expect(after, 'no refused command makes a canvas, bitmap, image URL or encode of the kinds counted').toEqual(
        before
      );
      expect(laterCalls, 'a refused command asks for no further charge').toEqual([]);
      expect(await saveReports()).toBe(1);
      expect(stillOwed).toEqual(owed);
      expect(await custody(page)).toEqual(custodyOwed);
      expect(await workspaceIdentities(page)).toEqual(identities);

      // The refused commands have raised the file notice at the top and the carousel's own message at the bottom. The retry
      // notice is clear of both, and both buttons can be reached, on a desktop, a small desktop and a phone-sized screen.
      const dismiss = page.getByRole('button', { name: 'Dismiss message' });
      const viewport = page.viewportSize()!;
      for (const size of [viewport, { width: 1024, height: 768 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(size);
        await retry.click({ trial: true, timeout: 5000 });
        await dismiss.click({ trial: true, timeout: 5000 });
        // The layout is still moving for a moment after a resize, so the boxes are read until they hold.
        await expect(async () => {
          const top = (await dismiss.locator('..').boundingBox())!;
          const bottom = (await retry.locator('..').boundingBox())!;
          expect(top.y + top.height, `the notices stay apart at ${size.width} wide`).toBeLessThanOrEqual(bottom.y);
          const carousel = (await page.getByTestId('photo-carousel').boundingBox())!;
          const message = (await page.locator('[data-photo-notice]').first().boundingBox())!;
          expect(bottom.y + bottom.height, `the carousel stays uncovered at ${size.width} wide`).toBeLessThanOrEqual(
            Math.min(carousel.y, message.y)
          );
        }).toPass({ timeout: 5000 });
      }
      // Still phone-sized here. An open drawer lies over the notice, so a press meant for one of its items starts no retry.
      const under = (await retry.boundingBox())!;
      await page.getByTestId('mobile-menu-button').click();
      const drawer = page.getByRole('dialog', { name: 'Mobile Navigation Menu' });
      await expect(drawer).toBeVisible();
      const drawerTakesThePress = await page.evaluate(
        ([x, y]) => !!document.elementFromPoint(x, y)?.closest('[aria-label="Mobile Navigation Menu"]'),
        [under.x + under.width / 2, under.y + under.height / 2] as const
      );
      expect(drawerTakesThePress).toBe(true);
      await drawer.getByRole('button', { name: 'Close menu' }).click();
      await expect(drawer).toHaveCount(0);
      await page.setViewportSize(viewport);

      // The file notice closes on its own button and the retry notice stays. The next refused command raises it again.
      await dismiss.click();
      await expect(dismiss).toHaveCount(0);
      await expect(retry).toBeVisible();
      await clickToolButton(page, 'draw');
      await expect(dismiss).toBeVisible();

      // An ordinary retry while the refusal still stands: one more attempt, and nothing given up.
      const countBeforeRefusedRetry = (await displayCalls(page)).length;
      // By keyboard: the retry is one step back from the file notice's button.
      await dismiss.focus();
      await page.keyboard.press('Shift+Tab');
      await expect(retry).toBeFocused();
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await displayCalls(page)).length).toBe(countBeforeRefusedRetry + attempt.length);
      expect((await displayCalls(page)).slice(countBeforeRefusedRetry)).toEqual(attempt);
      await expect(retry).toBeVisible();
      expect(await ledgerState(page)).toEqual(owed);
      expect(await custody(page)).toEqual(custodyOwed);
      await expectRaster(page, rasterOf(PHOTO_B), 'the refused retry leaves B');
      await expectHistoryEnds(page, false, false);
      expect(await releaseReports()).toBe(1);

      // Only the injected refusal is lifted. The visible button settles what is owed.
      const countBeforeRetry = (await displayCalls(page)).length;
      await page.evaluate(() => void ((window as FaultWindow).__displayFault!.refusing = false));
      // By pointer, with the file notice still up. It said the page was busy, so it goes by itself once the page is free.
      await expect(dismiss).toBeVisible();
      await retry.click();
      await expect(retry).toHaveCount(0);
      await expect(dismiss).toHaveCount(0);
      await expect.poll(() => custody(page)).toEqual({ debt: false, held: false, decoding: null, releasing: false });
      const settled = await ledgerState(page);
      const retryCalls = (await displayCalls(page)).slice(countBeforeRetry);
      expect(retryCalls.filter(({ refused }) => !refused)).toHaveLength(1);
      expect(settled).toMatchObject({
        sameLedger: true,
        openReservations: 0,
        unmaterializedBytes: 0,
        headroomBytes: 0,
        cancelledBytes: 0,
      });

      // Ordinary work is back: a brush, the bytes Save writes, and A as it was left.
      const strokedB = await stroke(page, SIZE_B, STROKE.y, '#00ff00');
      await expectHistoryEnds(page, true, false);
      expect((await exportRaster(page, testInfo, 'saved-b')) === strokedB, 'the download of B is B').toBe(true);
      await expect(tabs(page).nth(1)).toHaveAccessibleName('saved-b');

      await tabs(page).nth(0).click();
      await expect(tabs(page).nth(0)).toHaveAttribute('aria-selected', 'true');
      await expectRaster(page, editedA, 'A keeps its stroke');
      await expectHistoryEnds(page, true, false);
      await expect(tabs(page).nth(0)).toHaveAccessibleName('a.png unsaved changes');
      await getUndoButton(page).click();
      await expectRaster(page, rasterOf(PHOTO_A), 'Undo on A restores its file');
      await getRedoButton(page).click();
      await expectRaster(page, editedA, 'Redo on A restores its stroke');
      expect((await workspaceIdentities(page)).all).toEqual(identities.all);

      // Recovery of the active document: B, made dirty again, survives a reload.
      await tabs(page).nth(1).click();
      await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
      await expectRaster(page, strokedB, 'B keeps its saved stroke');
      const dirtyB = await stroke(page, SIZE_B, 90, '#0000ff');
      await expect
        .poll(() => storedRecovery(page), { message: 'autosave stores the live document', timeout: 30_000 })
        .toEqual({ documentId: identities.all[1], historyIndex: 2 });
      // The fixture opens a blank document on every load, and a clean document replacing the empty editor gives up a copy
      // on offer. A user's reload opens none, so this one does not either.
      await page.addInitScript((key) => window.sessionStorage.removeItem(key), E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
      page.once('dialog', (dialog) => void dialog.accept());
      await page.reload();
      await page.getByTestId('autosave-recovery-recover-button').click();
      await expectRaster(page, dirtyB, 'recovery restores B with both strokes');
    } finally {
      await page.evaluate(() => (window as FaultWindow).__displayFault?.restore()).catch(() => {});
    }
  });
});
