import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import {
  fillSaveDialog,
  INTEGRATION_TEST_TIMEOUT_MS,
  openSaveDialog,
  submitSaveDialogForDownload,
  type ExportFormat,
} from './export/helpers';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { waitForCommittedAnts, waitForNoCommittedAnts } from './helpers/selection-ants';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

/**
 * A selection made on one photo never comes from, or lands on, the other (PEWORK-2175).
 *
 * The two photos are the same size, so nothing is cancelled by a frame change, and the same seed lies in a region of a
 * different shape on each: A is split by a vertical edge, B by a horizontal one. The mask a tool commits is read back by
 * inverting the selected pixels, so a selection computed from the other photo shows up as the wrong bytes.
 *
 * Supplied by the test, as in `two-photo-real-journeys.spec.ts`: the ledger and the gate's test-only profile, which a
 * production build refuses. No store, decode, selection algorithm or page authority is replaced.
 */

const SIZE = 64;
const SEED = { x: 8, y: 8 } as const;
const LEDGER_BUDGET_BYTES = 64 * 1024 * 1024;
const SWITCH_REFUSED = 'Could not switch photos. Finish the current edit and try again.';
const PNG_EXPORT: ExportFormat = { label: 'PNG', extension: '.png', verification: 'browser-pixels' };
const MOD = 'Control';

type Rgb = readonly [number, number, number];
type Point = Readonly<{ x: number; y: number }>;
type Photo = Readonly<{ name: string; first: Rgb; second: Rgb; inFirst: (x: number, y: number) => boolean }>;

const PHOTO_A: Photo = { name: 'a-vertical', first: [23, 167, 71], second: [179, 61, 137], inFirst: (x) => x < 24 };
const PHOTO_B: Photo = { name: 'b-horizontal', first: [211, 99, 5], second: [8, 142, 230], inFirst: (_, y) => y < 40 };

const everyPixel = <T>(at: (x: number, y: number) => T): T[] =>
  Array.from({ length: SIZE * SIZE }, (_, index) => at(index % SIZE, Math.floor(index / SIZE)));

/** The photo's raster, from its construction parameters and never from the app. */
const photoPixels = (photo: Photo): number[] =>
  everyPixel((x, y) => [...(photo.inFirst(x, y) ? photo.first : photo.second), 255]).flat();

/** The photo with the region under the seed inverted: what Invert leaves when exactly that region is selected. */
const regionInverted = (photo: Photo): number[] =>
  everyPixel((x, y) => {
    const rgb = photo.inFirst(x, y) ? photo.first : photo.second;
    return [...(photo.inFirst(x, y) ? rgb.map((value) => 255 - value) : rgb), 255];
  }).flat();

async function writePhoto(testInfo: TestInfo, photo: Photo): Promise<string> {
  const filePath = testInfo.outputPath(`${photo.name}.png`);
  await sharp(Buffer.from(photoPixels(photo)), { raw: { width: SIZE, height: SIZE, channels: 4 } })
    .png()
    .toFile(filePath);
  return filePath;
}

/** `identical`, or where and how the two rasters first differ. */
function difference(actual: readonly number[], expected: readonly number[]): string {
  if (actual.length !== expected.length) return `${actual.length} bytes, expected ${expected.length}`;
  const at = actual.findIndex((value, index) => value !== expected[index]);
  if (at === -1) return 'identical';
  const pixel = Math.floor(at / 4);
  const rgba = (bytes: readonly number[]) => bytes.slice(pixel * 4, pixel * 4 + 4).join();
  return `(${pixel % SIZE}, ${Math.floor(pixel / SIZE)}) is ${rgba(actual)}, expected ${rgba(expected)}`;
}

const canvasPixels = (page: Page): Promise<number[]> =>
  getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    return Array.from(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data);
  });

async function expectCanvas(page: Page, expected: readonly number[], message: string): Promise<void> {
  await expect.poll(async () => difference(await canvasPixels(page), expected), { message }).toBe('identical');
}

async function installGate(page: Page): Promise<void> {
  const installed = await page.evaluate(
    async ({ bytes, axis }) => {
      const load = (modulePath: string) => import(new URL(modulePath, window.location.origin).href);
      const { setExportMemoryPolicy } = await load('/src/contexts/export-memory-gate.ts');
      const { WorkspaceMemoryLedger } = await load('/src/engine/memory/architecture-workspace-memory-ledger.ts');
      setExportMemoryPolicy({
        ledger: new WorkspaceMemoryLedger(bytes),
        canvasCopies: 1,
        encoderCopies: 0,
        qualified: true,
      });
      const { installTestOnlySecondPhotoProfile } = await load('/src/contexts/second-photo-open-admission.ts');
      return installTestOnlySecondPhotoProfile({
        kind: 'test-only',
        maxWidth: axis,
        maxHeight: axis,
        maxEncodedBytes: 1024 * 1024,
      });
    },
    { bytes: LEDGER_BUDGET_BYTES, axis: SIZE }
  );
  expect(installed, 'the development build takes the test-only profile').toBe(true);
}

const tabs = (page: Page) => page.getByRole('tablist', { name: 'Open photos' }).getByRole('tab');
const historyEntries = (page: Page) => page.getByTitle('Click to go back to this state');

async function openPhotoA(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await (await chooser).setFiles(filePath);
  await expect
    .poll(() => getWorkspaceCanvas(page).evaluate((element) => (element as HTMLCanvasElement).width))
    .toBe(SIZE);
  await expectCanvas(page, photoPixels(PHOTO_A), 'A opens with exactly the pixels of its file');
}

async function addPhotoB(page: Page, filePath: string): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-add-photo-button').click();
  await (await chooser).setFiles(filePath);
  await expect(tabs(page)).toHaveCount(2);
  await expect(tabs(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(tabs(page).nth(1)).toContainText(PHOTO_B.name);
  await expectCanvas(page, photoPixels(PHOTO_B), 'B opens with exactly the pixels of its file');
  await expect(getUndoButton(page)).toBeDisabled();
  await expect(getRedoButton(page)).toBeDisabled();
}

async function showPhoto(page: Page, index: number, expected: readonly number[], message: string): Promise<void> {
  await tabs(page).nth(index).click();
  await expect(tabs(page).nth(index)).toHaveAttribute('aria-selected', 'true');
  await expectCanvas(page, expected, message);
}

/** The page position of a document point, through the canvas's `object-contain` box. */
async function pagePoint(page: Page, at: Point): Promise<Point> {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The canvas has no bounding box');
  const scale = Math.min(box.width / SIZE, box.height / SIZE);
  return {
    x: box.x + (box.width - SIZE * scale) / 2 + at.x * scale,
    y: box.y + (box.height - SIZE * scale) / 2 + at.y * scale,
  };
}

async function clickDocument(page: Page, at: Point, button: 'left' | 'right' = 'left'): Promise<void> {
  const point = await pagePoint(page, at);
  await page.mouse.click(point.x, point.y, { button });
}

type RegionTool = Readonly<{
  name: string;
  choose: (page: Page) => Promise<void>;
  select: (page: Page) => Promise<void>;
}>;

const REGION_TOOLS: readonly RegionTool[] = [
  {
    name: 'Magic Wand',
    choose: async (page) => {
      await clickToolButton(page, 'magic-wand');
      for (const id of ['#magic-wand-tolerance', '#magic-wand-smoothing']) {
        await page.locator(id).focus();
        await page.locator(id).press('Home');
      }
    },
    select: (page) => clickDocument(page, SEED),
  },
  {
    name: 'Quick Selection',
    choose: async (page) => {
      // Once used, the group's tile is Quick Selection itself.
      const tile = page.getByTestId('tool-button-quick-selection');
      if (await tile.isVisible()) {
        await tile.click();
      } else {
        await openToolFlyout(page, 'magic-wand');
        await selectFromFlyout(page, { toolName: 'quick-selection', label: 'Quick Selection Tool' });
      }
      await page.locator('#quick-selection-size').focus();
      await page.locator('#quick-selection-size').press('Home');
      // The slider publishes its value a frame later, and the controlled input shows the old one until then. A stroke
      // started sooner paints with the default brush, which reaches past the seed's region.
      const size = page.locator('#quick-selection-size');
      await expect(size).toHaveValue((await size.getAttribute('min'))!);
    },
    select: async (page) => {
      const from = await pagePoint(page, SEED);
      const to = await pagePoint(page, { x: SEED.x + 4, y: SEED.y + 4 });
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 6 });
      await page.mouse.up();
    },
  },
];

/** Add Photo cannot count a photo that still holds a selection, so the outline is dropped first; History keeps it. */
async function deselect(page: Page): Promise<void> {
  await page.keyboard.press(`${MOD}+d`);
  await waitForNoCommittedAnts(page, 'Deselect removes the outline');
  // A new History entry: whatever could be redone before is gone.
  await expect(getRedoButton(page)).toBeDisabled();
}

/** Selects under the seed and proves the committed mask is this photo's region by inverting it; the Invert stays. */
async function selectAndProve(page: Page, tool: RegionTool, photo: Photo): Promise<void> {
  const entries = await historyEntries(page).count();
  await tool.select(page);
  await waitForCommittedAnts(page, `the ${tool.name} selection on ${photo.name}`);
  await expect(historyEntries(page), 'one gesture is one History entry').toHaveCount(entries + 1);
  await expectCanvas(page, photoPixels(photo), 'selecting changes no pixel');
  await page.keyboard.press(`${MOD}+i`);
  await expectCanvas(page, regionInverted(photo), `exactly the seed's region of ${photo.name} is selected`);
  await expect(historyEntries(page)).toHaveCount(entries + 2);
}

async function exportedPixels(page: Page, testInfo: TestInfo, name: string): Promise<number[]> {
  await openSaveDialog(page);
  await fillSaveDialog(page, name, PNG_EXPORT.label);
  const download = await submitSaveDialogForDownload(page, PNG_EXPORT);
  const savedPath = testInfo.outputPath(`${name}.png`);
  await download.saveAs(savedPath);
  const { data } = await sharp(await readFile(savedPath))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return Array.from(data);
}

/** A band across both photos' edges, for the hand-drawn outlines. */
const BAND: readonly Point[] = [
  { x: 10, y: 20 },
  { x: 54, y: 20 },
  { x: 54, y: 56 },
  { x: 10, y: 56 },
];

/**
 * Well inside the band is inverted and well outside it is not; the anti-aliased border is not compared. `left` is the
 * band's left side: where it was drawn, or the edge a magnetic path settled on. Such a path leaves its corner anchors for
 * the edge a few rows in, so between the drawn side and that edge only the middle rows are compared.
 */
async function expectBandInverted(page: Page, photo: Photo, left = BAND[0]!.x): Promise<void> {
  const before = photoPixels(photo);
  await expect
    .poll(
      async () => {
        const now = await canvasPixels(page);
        const wrong = everyPixel((x, y) => {
          const inside = x >= left + 2 && x < 52 && y >= 22 && y < 54;
          const offBand = x < BAND[0]!.x - 2 || x >= 56 || y < 18 || y >= 58;
          const outside = offBand || (x < left - 2 && y >= 26 && y < 50);
          const at = (y * SIZE + x) * 4;
          const expected = [0, 1, 2].map((c) => (inside ? 255 - before[at + c]! : before[at + c]!));
          return (inside || outside) && expected.some((value, c) => now[at + c] !== value) ? `${x},${y}` : '';
        });
        return wrong.filter(Boolean).slice(0, 16);
      },
      { message: `exactly the band of ${photo.name} is selected` }
    )
    .toEqual([]);
}

/** A held drag through the document points; the caller releases the button. */
async function drag(page: Page, path: readonly Point[]): Promise<void> {
  const start = await pagePoint(page, path[0]!);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (const at of path.slice(1)) {
    const point = await pagePoint(page, at);
    await page.mouse.move(point.x, point.y, { steps: 8 });
  }
}

test.describe('selection source across two photos', () => {
  test.describe.configure({ timeout: INTEGRATION_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await installGate(page);
  });

  for (const tool of REGION_TOOLS) {
    test(`${tool.name} selects from the photo on screen and leaves the other one alone`, async ({ page }, testInfo) => {
      const pathB = await writePhoto(testInfo, PHOTO_B);
      await openPhotoA(page, await writePhoto(testInfo, PHOTO_A));
      await tool.choose(page);
      await selectAndProve(page, tool, PHOTO_A);
      await getUndoButton(page).click();
      await expectCanvas(page, photoPixels(PHOTO_A), 'Undo takes the Invert back');
      await deselect(page);
      const entriesA = await historyEntries(page).count();

      // Add Photo refuses while a selection tool is chosen, and says to choose Move.
      await page.keyboard.press('v');
      await addPhotoB(page, pathB);
      await tool.choose(page);
      await selectAndProve(page, tool, PHOTO_B);
      const saved = await exportedPixels(page, testInfo, `${tool.name.replace(' ', '-')}-b`);
      expect(difference(saved, regionInverted(PHOTO_B)), 'the saved file holds the same pixels').toBe('identical');
      await getUndoButton(page).click();
      await expectCanvas(page, photoPixels(PHOTO_B), 'Undo restores B');
      await getRedoButton(page).click();
      await expectCanvas(page, regionInverted(PHOTO_B), 'Redo inverts the same region again');
      await deselect(page);

      await showPhoto(page, 0, photoPixels(PHOTO_A), 'A kept its own pixels');
      await expect(historyEntries(page), 'A kept its own History').toHaveCount(entriesA);
      await waitForNoCommittedAnts(page, "B's selection did not land on A");
      // Undoing A's Deselect brings back the outline it had before B was opened: still A's region, not B's.
      await getUndoButton(page).click();
      await waitForCommittedAnts(page, "A's selection back");
      await page.keyboard.press(`${MOD}+i`);
      await expectCanvas(page, regionInverted(PHOTO_A), "A's selection is still its own region");
      await getUndoButton(page).click();
      await expectCanvas(page, photoPixels(PHOTO_A), 'Undo restores A');
      await deselect(page);
      // With B open, a fresh selection on A still reads A.
      await tool.choose(page);
      await selectAndProve(page, tool, PHOTO_A);
      await showPhoto(page, 1, regionInverted(PHOTO_B), 'B kept its own pixels');
    });
  }

  const DRAFT_TOOLS = [
    { name: 'Polygonal Lasso', toolName: 'polygonal-lasso', label: 'Polygonal Lasso Tool', alt: false },
    { name: 'Magnetic Lasso', toolName: 'feather-magnetic-lasso', label: 'Magnetic Lasso Tool', alt: true },
  ] as const;

  for (const lasso of DRAFT_TOOLS) {
    test(`an unfinished ${lasso.name} draft on A keeps A on screen and never reaches B`, async ({ page }, testInfo) => {
      const pathB = await writePhoto(testInfo, PHOTO_B);
      await openPhotoA(page, await writePhoto(testInfo, PHOTO_A));
      await addPhotoB(page, pathB);
      await showPhoto(page, 0, photoPixels(PHOTO_A), 'A is on screen again');
      await openToolFlyout(page, 'freehand-lasso');
      await selectFromFlyout(page, { toolName: lasso.toolName, label: lasso.label });
      // The magnetic tool starts with a soft edge; the exact check below needs a hard one.
      if (lasso.alt) await page.getByRole('slider', { name: /^Feather/ }).press('Home');
      const entriesA = await historyEntries(page).count();
      // Alt keeps the magnetic anchors where they were clicked instead of snapping them to an edge.
      const draw = async (anchors: readonly Point[]) => {
        if (lasso.alt) await page.keyboard.down('Alt');
        for (const anchor of anchors) await clickDocument(page, anchor);
        if (lasso.alt) await page.keyboard.up('Alt');
      };
      await draw([
        { x: 10, y: 10 },
        { x: 50, y: 10 },
        { x: 50, y: 50 },
      ]);

      await tabs(page).nth(1).click();
      await expect(page.getByText(SWITCH_REFUSED), 'switching with an open draft is refused aloud').toBeVisible();
      await expect(tabs(page).nth(0)).toHaveAttribute('aria-selected', 'true');
      await expect(historyEntries(page)).toHaveCount(entriesA);

      await page.keyboard.press('Escape');
      await showPhoto(page, 1, photoPixels(PHOTO_B), 'with the draft cancelled, B shows its own pixels');
      await page.keyboard.press('Enter');
      await clickDocument(page, { x: 30, y: 30 }, 'right');
      await waitForNoCommittedAnts(page, "A's draft must not become a selection on B");
      await expectCanvas(page, photoPixels(PHOTO_B), 'B is untouched');
      await expect(getUndoButton(page), 'B has no History entry').toBeDisabled();

      // A fresh outline on B selects B's own pixels.
      await draw(BAND);
      await page.keyboard.press('Enter');
      await waitForCommittedAnts(page, `the ${lasso.name} selection on B`);
      await page.keyboard.press(`${MOD}+i`);
      await expectBandInverted(page, PHOTO_B);
      const invertedB = await canvasPixels(page);

      await deselect(page);
      await showPhoto(page, 0, photoPixels(PHOTO_A), 'A is untouched');
      await expect(historyEntries(page), 'A gained no entry').toHaveCount(entriesA);
      await waitForNoCommittedAnts(page, "B's selection did not land on A");

      // With B open and holding its own edit, the same outline on A reads and changes A alone.
      await draw(BAND);
      await page.keyboard.press('Enter');
      await waitForCommittedAnts(page, `the ${lasso.name} selection on A`);
      await page.keyboard.press(`${MOD}+i`);
      // The magnetic path runs along A's own vertical edge at x=24 instead of the straight left side. B has no edge there,
      // so this also shows the tool read the photo on screen.
      await expectBandInverted(page, PHOTO_A, lasso.alt ? 24 : undefined);
      await expect(historyEntries(page), 'A gained the selection and the Invert').toHaveCount(entriesA + 2);
      await deselect(page);
      await showPhoto(page, 1, invertedB, 'B kept its own pixels');
    });
  }

  test('a freehand outline stays on its photo, and a cancelled stroke reaches neither', async ({ page }, testInfo) => {
    const pathB = await writePhoto(testInfo, PHOTO_B);
    await openPhotoA(page, await writePhoto(testInfo, PHOTO_A));
    await addPhotoB(page, pathB);
    await showPhoto(page, 0, photoPixels(PHOTO_A), 'A is on screen again');
    await openToolFlyout(page, 'freehand-lasso');
    await selectFromFlyout(page, { toolName: 'freehand-lasso', label: 'Lasso Tool' });
    const entriesA = await historyEntries(page).count();

    // Escape drops the stroke while the button is still down; releasing it afterwards selects nothing.
    await drag(page, BAND.slice(0, 3));
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await waitForNoCommittedAnts(page, 'a cancelled stroke is no selection');
    await expect(historyEntries(page)).toHaveCount(entriesA);
    await expectCanvas(page, photoPixels(PHOTO_A), 'A is untouched by the cancelled stroke');

    await showPhoto(page, 1, photoPixels(PHOTO_B), 'B shows its own pixels');
    await expect(getUndoButton(page), 'B has no History entry').toBeDisabled();
    await drag(page, [...BAND, BAND[0]!]);
    await page.mouse.up();
    await waitForCommittedAnts(page, 'the freehand selection on B');
    await page.keyboard.press(`${MOD}+i`);
    await expectBandInverted(page, PHOTO_B);
    const invertedB = await canvasPixels(page);
    await deselect(page);

    await showPhoto(page, 0, photoPixels(PHOTO_A), 'A is untouched');
    await expect(historyEntries(page), 'A gained no entry').toHaveCount(entriesA);
    await waitForNoCommittedAnts(page, "B's selection did not land on A");
    await drag(page, [...BAND, BAND[0]!]);
    await page.mouse.up();
    await waitForCommittedAnts(page, 'the freehand selection on A');
    await page.keyboard.press(`${MOD}+i`);
    await expectBandInverted(page, PHOTO_A);
    await expect(historyEntries(page), 'A gained the selection and the Invert').toHaveCount(entriesA + 2);
    await deselect(page);
    await showPhoto(page, 1, invertedB, 'B kept its own pixels');
  });
});
