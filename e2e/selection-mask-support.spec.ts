import { expect, type Page, test } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { PAINT_TOOLS_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

/**
 * PEWORK-2063: a selected Brush or Pencil preview erases the tiles the selection cannot reach without building
 * a mask for them. The reference is the same app, in the same document, with the selection support reported as
 * unknown, which is the path that builds a mask for every tile.
 *
 * PEWORK-2064: at a fractional backing scale the tile edges fall between backing pixels. The preview must still
 * leave nothing outside the selection and leave the stroke inside it as it is without a selection.
 */

type Point = { x: number; y: number };

const SUPPORT_MODULE = '**/src/components/Main/selection-tile-support.ts*';
/** The real module, with a switch that reports every selection's support as unknown. */
const SWITCHED_SUPPORT = `
import * as real from '/src/components/Main/selection-tile-support.ts?real';
export const isTileOutsideSupport = real.isTileOutsideSupport;
export const paintSelectionSupport = (selection) =>
  window.__allTiles ? null : real.paintSelectionSupport(selection);
`;

/** Counts tile-sized offscreen canvases: a mask and its rasterizing scratch. */
function countTileCanvases() {
  const counted = window as unknown as { __tileCanvases: number };
  counted.__tileCanvases = 0;
  window.OffscreenCanvas = class extends window.OffscreenCanvas {
    constructor(width: number, height: number) {
      super(width, height);
      if (width <= 258 && height <= 258) counted.__tileCanvases += 1;
    }
  };
}

/** Where a document point is on screen, under the fit the app itself published. */
async function onScreen(page: Page, point: Point, frame: Point): Promise<Point> {
  const container = page.getByTestId('workspace-container');
  const size = await container.evaluate((node) => ({
    width: Number(node.getAttribute('data-fit-document-width')),
    height: Number(node.getAttribute('data-fit-document-height')),
  }));
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  const offset = documentToCanvasOffset(box, point.x, point.y, size, frame);
  return { x: box.x + offset.x, y: box.y + offset.y };
}

async function drag(page: Page, from: Point, to: Point, frame: Point, release = true) {
  const start = await onScreen(page, from, frame);
  const end = await onScreen(page, to, frame);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  if (release) await page.mouse.up();
}

/** Holds on to the preview as it is now, to compare a selected preview of the same stroke with. */
async function keepUnselectedPreview(page: Page) {
  await page.getByTestId('tool-overlay-canvas').evaluate(async (node) => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    const canvas = node as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    Object.assign(window, { __unselected: data });
  });
}

/**
 * A digest of one canvas, and how many of its pixels are painted inside and outside `inside` (backing pixels).
 * `altered` counts the pixels well inside it that differ from the kept unselected preview.
 */
async function readSurface(page: Page, testId: string, inside: number[] = [0, 0, 0, 0]) {
  return page.getByTestId(testId).evaluate(async (node, [left, top, right, bottom]) => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    const canvas = node as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const unselected = (window as unknown as { __unselected?: Uint8ClampedArray }).__unselected;
    let painted = 0;
    let leaked = 0;
    let altered = 0;
    for (let index = 3; index < data.length; index += 4) {
      const x = ((index - 3) / 4) % canvas.width;
      const y = Math.floor((index - 3) / 4 / canvas.width);
      // Four backing pixels in from `inside`, which already has two of slack around the selection.
      if (unselected && x >= left + 4 && x < right - 4 && y >= top + 4 && y < bottom - 4) {
        if (data[index] !== unselected[index]) altered += 1;
      }
      if (data[index] === 0) continue;
      if (x >= left && x < right && y >= top && y < bottom) painted += 1;
      else leaked += 1;
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    return { digest: Array.from(digest).join(), painted, leaked, altered };
  }, inside);
}

const workspaceDigest = async (page: Page) => (await readSurface(page, 'workspace-canvas')).digest;

const scenarios = [
  { toolName: 'brush', ratio: 1, frame: { x: 0, y: 0 } },
  { toolName: 'brush', ratio: 1.1, frame: { x: 37, y: 23 } },
  { toolName: 'pencil', ratio: 1.3333, frame: { x: 0, y: 0 } },
  { toolName: 'pencil', ratio: 2, frame: { x: 37, y: 23 } },
] as const;

for (const { toolName, ratio, frame } of scenarios) {
  test.describe(`at a ${ratio}x backing store`, () => {
    test.use({ deviceScaleFactor: ratio });

    test(`a selected ${toolName} stroke matches the all-tiles path in preview, commit, Undo and Redo`, async ({
      page,
    }) => {
      test.setTimeout(PAINT_TOOLS_TEST_TIMEOUT_MS);
      await page.addInitScript(countTileCanvases);
      await page.route(SUPPORT_MODULE, (route) =>
        route.request().url().includes('?real')
          ? route.continue()
          : route.fulfill({ contentType: 'text/javascript', body: SWITCHED_SUPPORT })
      );
      await page.goto('/');
      await expect(getWorkspaceCanvas(page)).toBeVisible();

      const cropped = frame.x !== 0;
      if (cropped) {
        await clickToolButton(page, 'crop');
        await drag(page, frame, { x: 797, y: 590 }, { x: 0, y: 0 });
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-fit-document-width', '760');
      }

      const pickPaintTool = async () => {
        if (toolName === 'brush') await clickToolButton(page, 'brush');
        else {
          await openToolFlyout(page, 'brush');
          await selectFromFlyout(page, { toolName: 'pencil', label: 'Pencil Tool' });
        }
        await expectToolSelected(page, toolName);
      };
      await pickPaintTool();
      await setForegroundColor(page, '#cc0000');

      // A long diagonal through the selection, from one end of the canvas to the other.
      const from = { x: frame.x + 15.3, y: frame.y + 17.7 };
      const to = { x: frame.x + 724.6, y: frame.y + 371.2 };
      const unstroked = await workspaceDigest(page);
      await drag(page, from, to, frame, false);
      await keepUnselectedPreview(page);
      await page.mouse.up();
      await expect.poll(() => workspaceDigest(page)).not.toBe(unstroked);
      await getUndoButton(page).click();
      await expect.poll(() => workspaceDigest(page)).toBe(unstroked);

      // A small selection across the tile seams at canvas x 512 and y 256.
      await clickToolButton(page, 'rectangular-selection');
      const corner = { x: frame.x + 490, y: frame.y + 236 };
      const opposite = { x: frame.x + 540, y: frame.y + 290 };
      await drag(page, corner, opposite, frame);
      await waitForCommittedAnts(page, 'the paint-constraining selection');
      await pickPaintTool();

      // Two backing pixels of slack around the selection for its rounded drag corners.
      const inside = [
        (corner.x - frame.x) * ratio - 2,
        (corner.y - frame.y) * ratio - 2,
        (opposite.x - frame.x) * ratio + 2,
        (opposite.y - frame.y) * ratio + 2,
      ];
      const baseline = await workspaceDigest(page);

      const stroke = async (allTiles: boolean) => {
        await page.evaluate((value) => Object.assign(window, { __allTiles: value }), allTiles);
        await page.evaluate(() => Object.assign(window, { __tileCanvases: 0 }));
        await drag(page, from, to, frame, false);
        const preview = await readSurface(page, 'tool-overlay-canvas', inside);
        const tileCanvases = await page.evaluate(
          () => (window as unknown as { __tileCanvases: number }).__tileCanvases
        );
        await page.mouse.up();
        await expect.poll(() => workspaceDigest(page)).not.toBe(baseline);
        const committed = await workspaceDigest(page);
        await getUndoButton(page).click();
        await expect.poll(() => workspaceDigest(page)).toBe(baseline);
        await getRedoButton(page).click();
        await expect.poll(() => workspaceDigest(page)).toBe(committed);
        await getUndoButton(page).click();
        await expect.poll(() => workspaceDigest(page)).toBe(baseline);
        return { preview, committed, tileCanvases };
      };

      const reference = await stroke(true);
      const culled = await stroke(false);

      expect(reference.preview.painted).toBeGreaterThan(0);
      expect(reference.preview.leaked).toBe(0);
      expect(reference.preview.altered).toBe(0);
      expect(culled.preview).toEqual(reference.preview);
      expect(culled.committed).toBe(reference.committed);
      // Proof that the two strokes really took different paths.
      expect(culled.tileCanvases).toBeGreaterThan(0);
      expect(culled.tileCanvases).toBeLessThan(reference.tileCanvases);
    });
  });
}

// Strokes that miss the selection entirely, so the preview must be blank, where a backing pixel is easy to miss.
const misses = [
  // 765 x 0.9 is 688.5: the backing has 689 columns, one more than the single-precision transform reaches.
  { name: 'the last backing column', ratio: 0.9, width: 765, x: 764.5 },
  // The tile seam at x 256 is backing x 171.52, so the left tile owns pixel 171 of a stroke to its right. The
  // hundredth past 257 keeps the stroke's bounds in the right tile when the pointer position rounds down.
  { name: 'a pixel across a tile seam', ratio: 0.67, width: 800, x: 257.01 },
] as const;

for (const { name, ratio, width, x } of misses) {
  test.describe(`at a ${ratio}x backing store`, () => {
    test.use({ deviceScaleFactor: ratio });

    test(`a stroke outside the selection leaves nothing in ${name}`, async ({ page }) => {
      test.setTimeout(PAINT_TOOLS_TEST_TIMEOUT_MS);
      // Emulation reports a single-precision ratio; a zoomed browser can report the double the app then sizes with.
      await page.addInitScript(
        (value) => Object.defineProperty(window, 'devicePixelRatio', { get: () => value }),
        ratio
      );
      await page.goto('/');
      await expect(getWorkspaceCanvas(page)).toBeVisible();
      const origin = { x: 0, y: 0 };

      if (width !== 800) {
        await clickToolButton(page, 'crop');
        await drag(page, origin, { x: width, y: 590 }, origin);
        await page.keyboard.press('Enter');
        await expect(page.getByTestId('workspace-container')).toHaveAttribute('data-fit-document-width', `${width}`);
      }

      await clickToolButton(page, 'rectangular-selection');
      await drag(page, { x: 60, y: 60 }, { x: 110, y: 110 }, origin);
      await waitForCommittedAnts(page, 'the selection the stroke misses');
      await clickToolButton(page, 'brush');
      // Down to the one-pixel tip, so the stroke stays next to the column under test.
      for (let step = 0; step < 40; step += 1) await page.keyboard.press('[');

      await drag(page, { x, y: 150 }, { x, y: 450 }, origin, false);
      const preview = await readSurface(page, 'tool-overlay-canvas');
      await page.mouse.up();

      // Nothing is inside the empty rectangle given to the reader, so every painted pixel counts as leaked.
      expect(preview.leaked).toBe(0);
    });
  });
}

test('the native rasterizer puts no coverage in a tile the support calls outside', async ({ page }) => {
  test.setTimeout(PAINT_TOOLS_TEST_TIMEOUT_MS);
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();

  const results = await page.evaluate(async () => {
    const load = (path: string) => import(/* @vite-ignore */ path);
    const draw = (await load('/src/tools/draw.ts')) as typeof import('../src/tools/draw.ts');
    const tiles = (await load(
      '/src/components/Main/selection-tile-support.ts'
    )) as typeof import('../src/components/Main/selection-tile-support.ts');

    const square = (x: number, y: number, side: number) => [
      { x, y },
      { x: x + side, y },
      { x: x + side, y: y + side },
      { x, y: y + side },
    ];
    const sliver = [
      { x: 3.3, y: 2.2 },
      { x: 210.7, y: 150.1 },
      { x: 209.1, y: 151.9 },
    ];
    const shapes = [
      { points: [square(300.25, 280.75, 90)], featherRadius: 0, antiAlias: true },
      { points: [square(300.5, 280.5, 90)], featherRadius: 0, antiAlias: false },
      { points: [square(-20.4, -30.6, 90)], featherRadius: 3, antiAlias: true },
      { points: [square(40, 40, 300), square(120, 120, 100)], featherRadius: 3, antiAlias: true },
      { points: [sliver], featherRadius: 0, antiAlias: true },
      { points: [square(100, 100, 128)], featherRadius: 250, antiAlias: true },
    ];

    return shapes.map((shape) => {
      const selection = { ...shape, maskAlgorithmVersion: 2 as const };
      const support = tiles.paintSelectionSupport(selection)!;
      const side = 32;
      const size = { width: side, height: side };
      const peak = (x: number, y: number) => {
        const mask = draw.createSelectionMaskCanvas(draw.rebasePaintSelectionSnapshot(selection, { x, y }), size);
        const { data } = mask.getContext('2d')!.getImageData(0, 0, side, side);
        let strongest = 0;
        for (let index = 3; index < data.length; index += 4) strongest = Math.max(strongest, data[index]!);
        return strongest;
      };

      // Every outside tile along each edge of the support, at a fractional offset along it.
      const outside: { x: number; y: number }[] = [];
      for (let x = support.left - side; x <= support.right; x += side - 0.625) {
        outside.push({ x, y: support.top - side }, { x, y: support.bottom });
      }
      for (let y = support.top - side; y <= support.bottom; y += side - 0.625) {
        outside.push({ x: support.left - side, y }, { x: support.right, y });
      }
      return {
        calledOutside: outside.every((origin) => tiles.isTileOutsideSupport(support, origin, size)),
        covered: outside.filter(({ x, y }) => peak(x, y) > 0).length,
        // The shape itself must show up, so a blank rasterizer cannot pass.
        control: peak(shape.points[0]![0]!.x - 8, shape.points[0]![0]!.y - 8),
      };
    });
  });

  for (const result of results) {
    expect(result).toMatchObject({ calledOutside: true, covered: 0 });
    expect(result.control).toBeGreaterThan(0);
  }
});
