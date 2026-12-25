import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';

/**
 * The first photo's first pixels after File > Open (PEWORK-1452).
 *
 * File > Open resolves in the test as soon as the file input has its file; the decode and the document replacement come
 * later, so until then the canvas still holds the previous document (the 800x600 startup one). A readback taken then
 * is early, not wrong. It also matters how it is read: returning a whole 800x600 canvas to the test is 1,920,000
 * numbers, which on a loaded runner can outlast the poll that asked for it, leaving a timeout with no received value.
 * So every read here compares inside the page and returns one small record, and a failure prints that record.
 */

const SIZE = 64;
/** The startup document the shared fixture opens, which File > Open replaces. */
const PREVIOUS = { width: 800, height: 600 };
const LEFT = [23, 167, 71, 255];
const RIGHT = [179, 61, 137, 255];
/** The bottom rows are transparent: the control for alpha. */
const TRANSPARENT_FROM_Y = 56;
/** A pixel no part of the photo has, and where the planted case puts it. */
const PLANTED = { x: 5, y: 7, rgba: [211, 99, 5, 255] };

const PHOTO = Array.from({ length: SIZE * SIZE }, (_, index) => {
  if (Math.floor(index / SIZE) >= TRANSPARENT_FROM_Y) return [0, 0, 0, 0];
  return index % SIZE < SIZE / 2 ? LEFT : RIGHT;
}).flat();

/** What the workspace shows now, against the file. `plant` first writes one wrong pixel, in the same task as the read. */
async function readCanvas(page: Page, plant?: typeof PLANTED) {
  return getWorkspaceCanvas(page).evaluate(
    (element, { expected, size, stale }) => {
      const canvas = element as HTMLCanvasElement;
      const context = canvas.getContext('2d')!;
      if (stale) {
        context.save();
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.fillStyle = `rgb(${stale.rgba.slice(0, 3).join()})`;
        context.fillRect(stale.x, stale.y, 1, 1);
        context.restore();
      }
      const { width, height } = canvas;
      const data = context.getImageData(0, 0, width, height).data;
      let mismatches = 0;
      let first: { x: number; y: number; actual: number[] | null; expected: number[] | null } | null = null;
      for (let y = 0; y < Math.max(height, size); y += 1) {
        for (let x = 0; x < Math.max(width, size); x += 1) {
          const at = x < width && y < height ? (y * width + x) * 4 : -1;
          const want = x < size && y < size ? (y * size + x) * 4 : -1;
          if (
            at >= 0 &&
            want >= 0 &&
            [0, 1, 2, 3].every((channel) => data[at + channel] === expected[want + channel])
          ) {
            continue;
          }
          mismatches += 1;
          first ??= {
            x,
            y,
            actual: at < 0 ? null : Array.from(data.slice(at, at + 4)),
            expected: want < 0 ? null : expected.slice(want, want + 4),
          };
        }
      }
      const workspace = document.querySelector('[data-testid="workspace-container"]')!;
      const css = canvas.getBoundingClientRect();
      return {
        documentSize: {
          width: Number(workspace.getAttribute('data-fit-document-width')),
          height: Number(workspace.getAttribute('data-fit-document-height')),
        },
        backing: { width, height },
        css: { width: css.width, height: css.height },
        dpr: window.devicePixelRatio,
        paintSource: canvas.dataset.presentationPaintSource ?? null,
        mismatches,
        first,
      };
    },
    { expected: PHOTO, size: SIZE, stale: plant }
  );
}

/** `identical`, or the whole record, so the failure in a CI log carries it. */
function verdict(record: Awaited<ReturnType<typeof readCanvas>>): string {
  const { documentSize, mismatches } = record;
  const identical = mismatches === 0 && documentSize.width === SIZE && documentSize.height === SIZE;
  return identical ? 'identical' : JSON.stringify(record);
}

async function expectPhoto(page: Page): Promise<void> {
  await expect
    .poll(async () => verdict(await readCanvas(page)), { message: 'the photo is shown with exactly its file pixels' })
    .toBe('identical');
}

/** Each test calls this itself: a navigation in a before hook would run on the hook's budget. */
async function startEditor(page: Page): Promise<void> {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
}

async function openPhoto(page: Page, testInfo: TestInfo): Promise<void> {
  const filePath = testInfo.outputPath('photo.png');
  await sharp(Buffer.from(PHOTO), { raw: { width: SIZE, height: SIZE, channels: 4 } })
    .png()
    .toFile(filePath);
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooser).setFiles(filePath);
}

/**
 * Holds the open between the browser's decode and the document replacement, at the copy the app takes of the decoded
 * image, until `release` is called.
 */
async function holdOpen(page: Page) {
  const gate = await page.evaluateHandle((size) => {
    const copy = window.createImageBitmap.bind(window) as (...args: unknown[]) => Promise<ImageBitmap>;
    const state = { held: false, release: () => {} };
    const released = new Promise<void>((resolve) => {
      state.release = resolve;
    });
    window.createImageBitmap = (async (...args: unknown[]) => {
      if (args[0] instanceof HTMLImageElement && args[0].naturalWidth === size) {
        state.held = true;
        await released;
      }
      return copy(...args);
    }) as typeof window.createImageBitmap;
    return state;
  }, SIZE);
  return {
    reached: () => expect.poll(() => gate.evaluate((state) => state.held), { message: 'the open is held' }).toBe(true),
    release: () => gate.evaluate((state) => state.release()),
  };
}

test.describe('the first photo after File > Open', () => {
  test('is shown with exactly the pixels of its file', async ({ page }, testInfo) => {
    await startEditor(page);
    await openPhoto(page, testInfo);
    await expectPhoto(page);
  });

  test('is not there yet while the open is held: the canvas is still the previous document', async ({
    page,
  }, testInfo) => {
    await startEditor(page);
    const open = await holdOpen(page);
    await openPhoto(page, testInfo);
    await open.reached();
    const early = await readCanvas(page);
    expect(early).toMatchObject({ documentSize: PREVIOUS, backing: PREVIOUS });
    expect(verdict(early)).not.toBe('identical');
    await open.release();
    await expectPhoto(page);
  });

  test('a planted stale pixel fails the comparison and is located', async ({ page }, testInfo) => {
    await startEditor(page);
    await openPhoto(page, testInfo);
    await expectPhoto(page);
    const planted = await readCanvas(page, PLANTED);
    expect(planted).toMatchObject({
      mismatches: 1,
      first: { x: PLANTED.x, y: PLANTED.y, actual: PLANTED.rgba, expected: LEFT },
    });
    expect(verdict(planted)).not.toBe('identical');
  });
});
