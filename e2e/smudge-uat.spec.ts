/**
 * Smudge, measured through the real editor: the acceptance evidence the 10 Dec UAT asked
 * for (Supabase PEMSG-828 / PEMSG-830, work item PEWORK-100).
 *
 * The unit suite (`src/tools/__tests__/smudgeV2.test.ts`) proves the processor. This file
 * proves what a user sees: the pointer gesture, the options bar, preview, commit, history,
 * the layer the stroke writes to, and a PSD save and reopen. Every read is the workspace
 * canvas at document resolution, so a pixel named here is a document pixel.
 *
 * ## Fixtures
 *
 * Both fixtures are pasted, because a paste is the one route that puts an exact, known
 * raster on a non-bedrock layer at a known position: the clipboard bitmap is centred on the
 * 800x600 document (`src/contexts/useSelectionClipboard.ts`), so a W x H bitmap lands at
 * `((800 - W) / 2, (600 - H) / 2)`. Smudge refuses the bedrock layer, and the pasted layer
 * is the active one afterwards.
 *
 * - `STREAK`, 240x120 at (280, 240): the top half is an irregular high-contrast texture of
 *   6px cells, the bottom half a hard red | blue edge at document x 400.
 * - `PATCH`, 32x32 at (384, 284): the same texture, fully opaque, on a document whose other
 *   pixels are the white bedrock, so anything the stroke writes outside it is visible.
 *
 * The palette has no white, so "not white" is a reliable sign that the stroke wrote there.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { initializeCanvas, readPsd } from 'ag-psd';
import sharp from 'sharp';

import { expect, type Page, type TestInfo, test } from './fixtures/extended-test';
import { getWorkspaceCanvas, type ImageDataResult, loadImageData } from './helpers/canvas-helpers';
import { acceptDiscardPromptIfPresent } from './helpers/discard-prompt';
import { PAINT_TOOLS_TEST_TIMEOUT_MS } from './helpers/timeouts';
import {
  FLYOUT_VISIBLE_TIMEOUT_MS,
  clickToolButton,
  type FlyoutItem,
  hasOwnToolTile,
  selectFromFlyout,
  waitForFlyout,
} from './helpers/toolbar-helpers';
import { fillSaveDialog, openSaveDialog, submitSaveDialogForDownload } from './export/helpers';

type DocPoint = { x: number; y: number };
type Rect = { left: number; top: number; right: number; bottom: number };
type Rgb = readonly [number, number, number];

const DOCUMENT = { width: 800, height: 600 } as const;
const WHITE: Rgb = [255, 255, 255];
const RED: Rgb = [220, 30, 30];
const BLUE: Rgb = [30, 60, 220];
const TEXTURE_PALETTE: readonly Rgb[] = [RED, BLUE, [20, 20, 20], [40, 170, 60], [240, 200, 40]];
const TEXTURE_CELL = 6;

const STREAK = { width: 240, height: 120, left: 280, top: 240 } as const;
/** The document x of the red | blue edge in the bottom half of `STREAK`. */
const STREAK_EDGE_X = STREAK.left + STREAK.width / 2;
/** The streak stroke's row: the middle of the solid half, 30px from the texture above it. */
const STREAK_ROW = STREAK.top + 90;

const PATCH = { width: 32, height: 32, left: 384, top: 284 } as const;
/** The brush for the `PATCH` strokes: a 16px tip fits inside the patch with room to spare. */
const GROWTH_SIZE = 16;

const SMUDGE_ITEM: FlyoutItem = { toolName: 'smudge', label: 'Smudge Tool' };
const FOCUS_GROUP = ['blur', 'sharpen', 'smudge'] as const;

const PIXEL_POLL_TIMEOUT_MS = 15_000;
const PIXEL_POLL_INTERVAL_MS = 100;

/** A channel distance from white above which a pixel was certainly written by the stroke. */
const WRITTEN_FROM_WHITE = 60;

// ---------------------------------------------------------------------------------------
// Fixture rasters

/** A deterministic texture: every 6px cell takes one palette colour from a fixed LCG. */
function textureRgba(width: number, height: number, seed: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  const columns = Math.ceil(width / TEXTURE_CELL);
  const cells: Rgb[] = [];
  let state = seed >>> 0;
  for (let index = 0; index < columns * Math.ceil(height / TEXTURE_CELL); index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    cells.push(TEXTURE_PALETTE[state % TEXTURE_PALETTE.length]!);
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = cells[Math.floor(y / TEXTURE_CELL) * columns + Math.floor(x / TEXTURE_CELL)]!;
      data.set([color[0], color[1], color[2], 255], (y * width + x) * 4);
    }
  }
  return data;
}

function streakRgba(): Uint8ClampedArray {
  const data = textureRgba(STREAK.width, STREAK.height, 7);
  for (let y = STREAK.height / 2; y < STREAK.height; y += 1) {
    for (let x = 0; x < STREAK.width; x += 1) {
      const color = x < STREAK.width / 2 ? RED : BLUE;
      data.set([color[0], color[1], color[2], 255], (y * STREAK.width + x) * 4);
    }
  }
  return data;
}

/**
 * Pastes `rgba` through a deterministic system clipboard, the way
 * `e2e/source-backed-history.spec.ts` does, and waits until the composite shows it.
 */
async function pasteRaster(
  page: Page,
  rgba: Uint8ClampedArray,
  size: { width: number; height: number },
  at: { left: number; top: number }
): Promise<ImageDataResult> {
  await page.evaluate(
    async ({ pixels, width, height }) => {
      const source = document.createElement('canvas');
      source.width = width;
      source.height = height;
      const context = source.getContext('2d');
      if (!context) throw new Error('Missing source context');
      context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
      const blob = await new Promise<Blob>((resolve, reject) => {
        source.toBlob((value) => (value ? resolve(value) : reject(new Error('Missing clipboard PNG'))), 'image/png');
      });
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { read: async () => [{ types: ['image/png'], getType: async () => blob }] },
      });
    },
    { pixels: Array.from(rgba), ...size }
  );
  await page.keyboard.press('ControlOrMeta+v');

  // Exact, not approximate: the paste is a copy, so every pixel of the fixture must be on
  // the document where the centring rule says it is.
  const expected = (raster: ImageDataResult) => {
    for (let y = 0; y < size.height; y += 1) {
      for (let x = 0; x < size.width; x += 1) {
        const source = (y * size.width + x) * 4;
        const actual = pixel(raster, at.left + x, at.top + y);
        if (actual[0] !== rgba[source] || actual[1] !== rgba[source + 1] || actual[2] !== rgba[source + 2]) {
          return `first mismatch at document (${at.left + x}, ${at.top + y})`;
        }
      }
    }
    return 'exact';
  };
  await expect
    .poll(async () => expected(await readDocument(page)), {
      message: 'the pasted fixture must land, pixel for pixel, at the centred position',
      timeout: PIXEL_POLL_TIMEOUT_MS,
      intervals: [PIXEL_POLL_INTERVAL_MS],
    })
    .toBe('exact');
  return await readStableDocument(page);
}

// ---------------------------------------------------------------------------------------
// Document reads

/** The workspace composite at document resolution, whatever the device pixel ratio. */
async function readDocument(page: Page): Promise<ImageDataResult> {
  const dataUrl = await getWorkspaceCanvas(page).evaluate((node) => (node as HTMLCanvasElement).toDataURL('image/png'));
  const backing = await loadImageData(Buffer.from(dataUrl.split(',')[1]!, 'base64'));
  const ratio = backing.width / DOCUMENT.width;
  if (!Number.isInteger(ratio) || backing.height !== DOCUMENT.height * ratio) {
    throw new Error(`the workspace backing ${backing.width}x${backing.height} is not an integer multiple of 800x600`);
  }
  if (ratio === 1) return backing;
  const data = new Uint8ClampedArray(DOCUMENT.width * DOCUMENT.height * 4);
  const offset = Math.floor(ratio / 2);
  for (let y = 0; y < DOCUMENT.height; y += 1) {
    for (let x = 0; x < DOCUMENT.width; x += 1) {
      const source = ((y * ratio + offset) * backing.width + x * ratio + offset) * 4;
      data.set(backing.data.subarray(source, source + 4), (y * DOCUMENT.width + x) * 4);
    }
  }
  return { width: DOCUMENT.width, height: DOCUMENT.height, data };
}

function sameRaster(a: ImageDataResult, b: ImageDataResult): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  for (let index = 0; index < a.data.length; index += 1) if (a.data[index] !== b.data[index]) return false;
  return true;
}

/** Polls until two consecutive reads agree, so a result is never a frame mid-repaint. */
async function readStableDocument(page: Page): Promise<ImageDataResult> {
  let previous = await readDocument(page);
  const deadline = Date.now() + PIXEL_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await page.waitForTimeout(PIXEL_POLL_INTERVAL_MS * 2);
    const next = await readDocument(page);
    if (sameRaster(previous, next)) return next;
    previous = next;
  }
  throw new Error('the workspace never settled');
}

/** Polls until the document is exactly `expected`, reporting the differences if it never is. */
async function expectDocument(page: Page, expected: ImageDataResult, message: string): Promise<void> {
  await expect
    .poll(async () => describeDifference(await readDocument(page), expected), {
      message,
      timeout: PIXEL_POLL_TIMEOUT_MS,
      intervals: [PIXEL_POLL_INTERVAL_MS],
    })
    .toBe('identical');
}

function pixel(raster: ImageDataResult, x: number, y: number): Rgb {
  const index = (y * raster.width + x) * 4;
  return [raster.data[index]!, raster.data[index + 1]!, raster.data[index + 2]!];
}

function distance(a: Rgb, b: Rgb): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

type Difference = { count: number; max: number; mean: number; bounds: Rect | null };

/** Per-pixel RGBA differences, optionally only inside or only outside `rect` (inclusive). */
function difference(a: ImageDataResult, b: ImageDataResult, rect?: Rect, outside = false): Difference {
  let count = 0;
  let max = 0;
  let total = 0;
  let pixels = 0;
  let bounds: Rect | null = null;
  for (let y = 0; y < a.height; y += 1) {
    for (let x = 0; x < a.width; x += 1) {
      if (rect) {
        const inside = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
        if (inside === outside) continue;
      }
      pixels += 1;
      const index = (y * a.width + x) * 4;
      let largest = 0;
      for (let channel = 0; channel < 4; channel += 1) {
        largest = Math.max(largest, Math.abs(a.data[index + channel]! - b.data[index + channel]!));
      }
      total += largest;
      if (largest === 0) continue;
      count += 1;
      max = Math.max(max, largest);
      bounds = bounds
        ? {
            left: Math.min(bounds.left, x),
            top: Math.min(bounds.top, y),
            right: Math.max(bounds.right, x),
            bottom: Math.max(bounds.bottom, y),
          }
        : { left: x, top: y, right: x, bottom: y };
    }
  }
  return { count, max, mean: pixels === 0 ? 0 : total / pixels, bounds };
}

function describeDifference(actual: ImageDataResult, expected: ImageDataResult): string {
  if (actual.width !== expected.width || actual.height !== expected.height) {
    return `size ${actual.width}x${actual.height}, expected ${expected.width}x${expected.height}`;
  }
  const result = difference(actual, expected);
  return result.count === 0
    ? 'identical'
    : `${result.count} pixels differ (max ${result.max}) in ${JSON.stringify(result.bounds)}`;
}

/** The inclusive bounding box a round brush of `size` touches along `points`, plus a pixel. */
function strokeBox(points: readonly DocPoint[], size: number): Rect {
  const reach = Math.ceil(size / 2) + 1;
  return {
    left: Math.floor(Math.min(...points.map((p) => p.x))) - reach,
    top: Math.floor(Math.min(...points.map((p) => p.y))) - reach,
    right: Math.ceil(Math.max(...points.map((p) => p.x))) + reach,
    bottom: Math.ceil(Math.max(...points.map((p) => p.y))) + reach,
  };
}

function union(a: Rect, b: Rect): Rect {
  return {
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  };
}

function rectOf(box: { left: number; top: number; width: number; height: number }): Rect {
  return { left: box.left, top: box.top, right: box.left + box.width - 1, bottom: box.top + box.height - 1 };
}

// ---------------------------------------------------------------------------------------
// Evidence attachments

/** Attaches `rasters` cropped to `rect`, side by side and enlarged 3x, as one PNG strip. */
async function attachStrip(
  testInfo: TestInfo,
  name: string,
  rasters: readonly { label: string; raster: ImageDataResult }[],
  rect: Rect
): Promise<void> {
  const width = rect.right - rect.left + 1;
  const height = rect.bottom - rect.top + 1;
  const gap = 4;
  const strip = new Uint8ClampedArray((width * rasters.length + gap * (rasters.length - 1)) * height * 4).fill(255);
  const stripWidth = width * rasters.length + gap * (rasters.length - 1);
  rasters.forEach(({ raster }, panel) => {
    for (let y = 0; y < height; y += 1) {
      const from = ((rect.top + y) * raster.width + rect.left) * 4;
      strip.set(raster.data.subarray(from, from + width * 4), (y * stripWidth + panel * (width + gap)) * 4);
    }
  });
  const png = await sharp(Buffer.from(strip.buffer), { raw: { width: stripWidth, height, channels: 4 } })
    .resize(stripWidth * 3, height * 3, { kernel: 'nearest' })
    .png()
    .toBuffer();
  await testInfo.attach(`${name} (${rasters.map(({ label }) => label).join(' | ')})`, {
    body: png,
    contentType: 'image/png',
  });
}

/** A visible map of where two rasters differ: black where equal, brighter where further apart. */
function differenceImage(a: ImageDataResult, b: ImageDataResult, gain: number): ImageDataResult {
  const data = new Uint8ClampedArray(a.data.length);
  for (let index = 0; index < a.data.length; index += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      data[index + channel] = Math.abs(a.data[index + channel]! - b.data[index + channel]!) * gain;
    }
    data[index + 3] = 255;
  }
  return { width: a.width, height: a.height, data };
}

// ---------------------------------------------------------------------------------------
// Editor gestures

/** The document-to-CSS transform the workspace publishes; see `e2e/paint-tools.spec.ts`. */
async function toCss(page: Page): Promise<(point: DocPoint) => { x: number; y: number }> {
  const workspace = page.getByTestId('workspace-container');
  await expect(workspace).toHaveAttribute('data-fit-scale', /.+/);
  const view = await workspace.evaluate((node) => {
    const read = (name: string): number => {
      const value = Number(node.getAttribute(name));
      if (!Number.isFinite(value)) throw new Error(`${name} is not published`);
      return value;
    };
    return {
      fitScale: read('data-fit-scale'),
      offsetX: read('data-fit-offset-x'),
      offsetY: read('data-fit-offset-y'),
      rectX: read('data-fit-rect-x'),
      rectY: read('data-fit-rect-y'),
      rectWidth: read('data-fit-outer-width'),
      rectHeight: read('data-fit-outer-height'),
      scrollLeft: node.scrollLeft,
      scrollTop: node.scrollTop,
      zoom: read('data-view-effective-zoom'),
      panX: read('data-view-pan-x'),
      panY: read('data-view-pan-y'),
    };
  });
  const centerX = view.rectWidth / 2;
  const centerY = view.rectHeight / 2;
  return ({ x, y }) => ({
    x: view.rectX + centerX + view.panX + view.zoom * (view.offsetX + x * view.fitScale - centerX) - view.scrollLeft,
    y: view.rectY + centerY + view.panY + view.zoom * (view.offsetY + y * view.fitScale - centerY) - view.scrollTop,
  });
}

async function openBlankDocument(page: Page): Promise<void> {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  // Smudge refuses the bedrock layer, and the paste needs the blank document to exist.
  await expect
    .poll(async () => pixel(await readDocument(page), 400, 300).join(','), {
      message: 'the blank document is ready',
      timeout: PIXEL_POLL_TIMEOUT_MS,
      intervals: [PIXEL_POLL_INTERVAL_MS],
    })
    .toBe(WHITE.join(','));
}

/** Selects Smudge the way a mouse does, then sets its options bar. */
async function selectSmudge(page: Page, options: { size: number; hardness: number; strength: number }): Promise<void> {
  if (process.env.VITE_EXPERIMENTAL_TOOLS !== 'true') {
    await clickToolButton(page, 'smudge');
  } else {
    let opened = false;
    for (const name of FOCUS_GROUP) {
      if (!(await hasOwnToolTile(page, name))) continue;
      const tile = page.getByTestId(`tool-button-${name}`);
      await tile.dispatchEvent('pointerdown', { button: 0 });
      await expect(tile).toHaveAttribute('aria-expanded', 'true', { timeout: FLYOUT_VISIBLE_TIMEOUT_MS });
      await tile.dispatchEvent('pointerup', { button: 0 });
      await expect(page.getByRole('menu')).toBeVisible();
      opened = true;
      break;
    }
    if (!opened) {
      await page.getByTestId('tool-overflow-tile').click({ button: 'right' });
      await waitForFlyout(page);
    }
    await selectFromFlyout(page, SMUDGE_ITEM);
  }
  await setStrength(page, options.strength);
  for (const [name, value] of [
    ['Size', options.size],
    ['Hardness', options.hardness],
  ] as const) {
    const slider = page.getByRole('slider', { name });
    await slider.fill(String(value));
    await expect(slider).toHaveValue(String(value));
  }
  // `#smudge-mode`: the Layers panel's blend select is also named Mode.
  await expect(page.locator('#smudge-mode')).toHaveValue('normal');
  await expect(page.getByRole('checkbox', { name: 'Finger Painting' })).not.toBeChecked();
}

async function setStrength(page: Page, strength: number): Promise<void> {
  const slider = page.getByRole('slider', { name: 'Strength' });
  await slider.fill(String(strength));
  await expect(slider).toHaveValue(String(strength));
}

/**
 * Presses at `points[0]`, moves through every later point with `stepsPerLeg` pointer moves
 * per leg, and returns with the button still down so the caller can read the preview.
 */
async function pressAndDrag(page: Page, points: readonly DocPoint[], stepsPerLeg: number): Promise<void> {
  const css = await toCss(page);
  const start = css(points[0]!);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (const point of points.slice(1)) {
    const target = css(point);
    await page.mouse.move(target.x, target.y, { steps: stepsPerLeg });
  }
}

/** One complete stroke, then the settled document it committed. */
async function stroke(page: Page, points: readonly DocPoint[], stepsPerLeg: number): Promise<ImageDataResult> {
  const before = await readDocument(page);
  await pressAndDrag(page, points, stepsPerLeg);
  await page.mouse.up();
  return await readStableDocumentAfterChangeFrom(page, before);
}

/**
 * Waits for the commit to reach the canvas: the document must first leave `before` (or
 * the stroke legitimately changed nothing, which the caller asserts), then settle.
 */
async function readStableDocumentAfterChangeFrom(page: Page, before: ImageDataResult): Promise<ImageDataResult> {
  await expect
    .poll(async () => !sameRaster(await readDocument(page), before), {
      timeout: 5_000,
      intervals: [PIXEL_POLL_INTERVAL_MS],
    })
    .toBe(true)
    .catch(() => undefined);
  return await readStableDocument(page);
}

async function undo(page: Page): Promise<void> {
  const button = page.getByTestId('undo-button');
  await expect(button).toBeEnabled();
  await button.click();
}

async function redo(page: Page): Promise<void> {
  const button = page.getByTestId('redo-button');
  await expect(button).toBeEnabled();
  await button.click();
}

// ---------------------------------------------------------------------------------------

test.describe('Smudge acceptance (PEMSG-830)', () => {
  // A paste, an options bar, several strokes and history round trips, each read as a full
  // document; the suite's default budget is not enough on a cold module graph.
  test.describe.configure({ timeout: PAINT_TOOLS_TEST_TIMEOUT_MS });

  test.describe('HiDPI backing preservation', () => {
    test.use({ deviceScaleFactor: 2 });
    test('HiDPI smudge leaves distant Draw backing pixels unchanged through history', async ({ page }, testInfo) => {
      await openBlankDocument(page);
      await clickToolButton(page, 'draw');
      const size = page.getByRole('slider', { name: 'Size' });
      await size.fill('10');
      await expect(size).toHaveValue('10');
      await pressAndDrag(
        page,
        [
          { x: 300, y: 300 },
          { x: 500, y: 300 },
        ],
        30
      );
      await page.mouse.up();
      await readStableDocument(page);

      async function backing(): Promise<ImageDataResult> {
        const url = await getWorkspaceCanvas(page).evaluate((node) =>
          (node as HTMLCanvasElement).toDataURL('image/png')
        );
        const raster = await loadImageData(Buffer.from(url.split(',')[1]!, 'base64'));
        expect(raster.width).toBe(DOCUMENT.width * 2);
        expect(raster.height).toBe(DOCUMENT.height * 2);
        return raster;
      }
      function region(raster: ImageDataResult, x: number, y: number, width: number, height: number): number[] {
        const bytes: number[] = [];
        for (let row = y * 2; row < (y + height) * 2; row++) {
          const start = (row * raster.width + x * 2) * 4;
          bytes.push(...raster.data.subarray(start, start + width * 2 * 4));
        }
        return bytes;
      }
      const before = await backing();
      await selectSmudge(page, { size: 40, hardness: 100, strength: 50 });
      await pressAndDrag(
        page,
        [
          { x: 400, y: 260 },
          { x: 400, y: 340 },
        ],
        30
      );
      await readStableDocument(page);
      const preview = await backing();
      await page.mouse.up();
      await readStableDocument(page);
      const committed = await backing();
      expect(sameRaster(preview, committed), 'preview matches committed backing pixels').toBe(true);
      expect(region(committed, 380, 290, 40, 20), 'the stroke changes pixels near the crossing').not.toEqual(
        region(before, 380, 290, 40, 20)
      );
      for (const x of [295, 490]) {
        expect(region(committed, x, 290, 15, 20), 'distant Draw caps retain their backing pixels').toEqual(
          region(before, x, 290, 15, 20)
        );
      }
      await undo(page);
      await readStableDocument(page);
      expect(sameRaster(await backing(), before), 'undo restores the exact backing').toBe(true);
      await redo(page);
      await readStableDocument(page);
      expect(sameRaster(await backing(), committed), 'redo restores the exact backing').toBe(true);
      const logicalCommit = await readStableDocument(page);
      await openSaveDialog(page);
      await fillSaveDialog(page, 'hidpi-smudge', 'Photoshop PSD (layers)');
      const download = await submitSaveDialogForDownload(page, {
        label: 'Photoshop PSD (layers)',
        extension: '.psd',
        verification: 'container',
      });
      const saved = path.join(testInfo.outputDir, 'hidpi-smudge.psd');
      await download.saveAs(saved);
      const chooser = page.waitForEvent('filechooser');
      await page.getByTestId('header-file-menu-button').click();
      await page.getByTestId('header-file-open-button').click();
      await acceptDiscardPromptIfPresent(page);
      await (await chooser).setFiles(saved);
      await expectDocument(page, logicalCommit, 'PSD reopens with the same document-resolution pixels');
    });
  });

  test('a stroke carries the colour it picks up as one continuous streak, and preview equals commit', async ({
    page,
  }, testInfo) => {
    await openBlankDocument(page);
    const base = await pasteRaster(page, streakRgba(), STREAK, STREAK);
    await selectSmudge(page, { size: 30, hardness: 100, strength: 85 });

    const route = [
      { x: STREAK_EDGE_X - 60, y: STREAK_ROW },
      { x: STREAK_EDGE_X + 100, y: STREAK_ROW },
    ];
    for (let x = STREAK_EDGE_X; x <= STREAK_EDGE_X + 100; x += 1) {
      expect(pixel(base, x, STREAK_ROW), 'the fixture is blue right of the edge').toEqual(BLUE);
    }

    await pressAndDrag(page, route, 40);
    const preview = await readStableDocument(page);
    await page.mouse.up();
    const committed = await readStableDocument(page);
    expect(describeDifference(committed, preview), 'what the preview showed is exactly what was committed').toBe(
      'identical'
    );

    // The red picked up left of the edge is carried into the blue. The previous renderer
    // copied each dab from one spacing step behind the original pixels, so its red ended a
    // few pixels past the edge; 30px past it, only a carried pickup can still hold red.
    const profile: number[] = [];
    for (let x = STREAK_EDGE_X; x <= STREAK_EDGE_X + 90; x += 1) {
      let red = 0;
      for (let dy = -4; dy <= 4; dy += 1) red += pixel(committed, x, STREAK_ROW + dy)[0];
      profile.push(red / 9);
    }
    testInfo.annotations.push({
      type: 'red profile from the edge, every 10px',
      description: profile
        .filter((_, index) => index % 10 === 0)
        .map((v) => v.toFixed(0))
        .join(', '),
    });
    expect(profile[30], 'red carried 30px past the edge').toBeGreaterThan(BLUE[0] + 60);
    expect(profile[60], 'red still carried 60px past the edge').toBeGreaterThan(BLUE[0] + 20);

    // One continuous streak, not a row of stamped islands: the carried red only fades as the
    // stroke travels, so along the path it never climbs back by more than a rounding step.
    const rises = profile.slice(1).filter((value, index) => value - profile[index]! > 3).length;
    expect(rises, `the red along the path fades without islands: ${profile.map((v) => v.toFixed(0)).join(',')}`).toBe(
      0
    );

    // Nothing outside the reach of the brush moves, including the texture 15px above it.
    const reach = strokeBox(route, 30);
    const outside = difference(committed, base, reach, true);
    expect(outside.count, `pixels changed outside the stroke: ${JSON.stringify(outside.bounds)}`).toBe(0);

    await attachStrip(
      testInfo,
      'streak across a hard edge at 85%',
      [
        { label: 'before', raster: base },
        { label: 'preview', raster: preview },
        { label: 'commit', raster: committed },
      ],
      rectOf(STREAK)
    );

    await undo(page);
    await expectDocument(page, base, 'undo restores the pixels the stroke changed');
    await redo(page);
    await expectDocument(page, committed, 'redo puts back exactly the committed stroke');
  });

  test('dense and sparse pointer input give the same smudge along the same path', async ({ page }, testInfo) => {
    await openBlankDocument(page);
    const base = await pasteRaster(page, streakRgba(), STREAK, STREAK);
    await selectSmudge(page, { size: 24, hardness: 100, strength: 60 });

    // A straight drag across the texture. Dense and sparse pointer moves trace the same line,
    // so the dabs fall at the same arc-length positions and the pixels must agree.
    const straight = [
      { x: STREAK.left + 20, y: STREAK.top + 25 },
      { x: STREAK.left + 200, y: STREAK.top + 25 },
    ];
    const dense = await stroke(page, straight, 60);
    await undo(page);
    await expectDocument(page, base, 'undo restores the pixels before the sparse run');
    const sparse = await stroke(page, straight, 2);
    await undo(page);
    await expectDocument(page, base, 'undo restores the pixels before the repeat run');
    const repeat = await stroke(page, straight, 60);
    expect(describeDifference(repeat, dense), 'the same input twice gives the same pixels').toBe('identical');

    const reach = strokeBox(straight, 24);
    const changed = difference(dense, base, reach);
    expect(changed.count, 'the stroke moved a measurable area').toBeGreaterThan(1500);
    const between = difference(sparse, dense, reach);
    testInfo.annotations.push({
      type: 'straight: dense vs sparse',
      description: `${between.count} of ${changed.count} changed pixels differ, max ${between.max}, mean ${between.mean.toFixed(3)}`,
    });
    expect(between.max, 'the largest per-channel difference between dense and sparse input').toBeLessThanOrEqual(8);
    expect(between.mean, 'the mean difference between dense and sparse input').toBeLessThanOrEqual(0.25);
    expect(difference(sparse, base, reach, true).count, 'sparse input changes nothing outside the brush').toBe(0);

    // An L. The path is a smoothing spline through the pointer samples
    // (`src/util/smudge-spline.ts`), so two samples at the corner round it more than sixty
    // do: the corner itself may differ, and so may what the pickup carries out of it. The
    // first leg, up to where the spline starts to bend, must still agree: with two samples per
    // leg the sparse spline bends from the leg's midpoint sample on, so the window stops a
    // brush radius before it.
    await undo(page);
    await expectDocument(page, base, 'undo restores the pixels before the L runs');
    const corner = { x: STREAK.left + 160, y: STREAK.top + 25 };
    const ell = [straight[0]!, corner, { x: STREAK.left + 160, y: STREAK.top + 95 }];
    const denseL = await stroke(page, ell, 60);
    await undo(page);
    await expectDocument(page, base, 'undo restores the pixels before the sparse L');
    const sparseL = await stroke(page, ell, 2);
    const midpoint = (straight[0]!.x + corner.x) / 2;
    const firstLeg = { ...strokeBox([straight[0]!, corner], 24), right: Math.floor(midpoint) - 14 };
    const legDifference = difference(sparseL, denseL, firstLeg);
    const cornerDifference = difference(sparseL, denseL, strokeBox(ell, 24));
    testInfo.annotations.push({
      type: 'L: dense vs sparse',
      description: `first leg max ${legDifference.max} in ${JSON.stringify(legDifference.bounds)}; whole stroke ${cornerDifference.count} pixels differ in ${JSON.stringify(cornerDifference.bounds)}`,
    });
    expect(legDifference.max, 'the L agrees along its first leg').toBeLessThanOrEqual(8);

    await attachStrip(
      testInfo,
      'straight stroke at 60%, dense vs sparse input',
      [
        { label: 'before', raster: base },
        { label: 'dense', raster: dense },
        { label: 'sparse', raster: sparse },
        { label: '|dense - sparse| x8', raster: differenceImage(dense, sparse, 8) },
      ],
      rectOf(STREAK)
    );
    await attachStrip(
      testInfo,
      'L-shaped stroke at 60%, dense vs sparse input',
      [
        { label: 'dense', raster: denseL },
        { label: 'sparse', raster: sparseL },
        { label: '|dense - sparse| x8', raster: differenceImage(denseL, sparseL, 8) },
      ],
      rectOf(STREAK)
    );
  });

  test('a stroke past the layer edge grows the layer, which survives undo, redo, and a PSD save and reopen', async ({
    page,
  }, testInfo) => {
    await openBlankDocument(page);
    const base = await pasteRaster(page, textureRgba(PATCH.width, PATCH.height, 11), PATCH, PATCH);
    const patch = rectOf(PATCH);
    await selectSmudge(page, { size: GROWTH_SIZE, hardness: 100, strength: 100 });

    // Every stroke starts with the whole tip inside the patch. At 100% the pickup never
    // refreshes, so the pixels behind the brush end up holding the TRAILING edge of what it
    // picked up; a tip that started half outside the layer would carry that transparency
    // along the whole streak, as an unlocked Photoshop layer does.
    const rightward = [
      { x: PATCH.left + 14, y: PATCH.top + 16 },
      { x: PATCH.left + 86, y: PATCH.top + 16 },
    ];
    const afterRight = await stroke(page, rightward, 30);
    for (let x = patch.right + 10; x <= patch.right + 40; x += 1) {
      const written = distance(pixel(afterRight, x, PATCH.top + 16), WHITE);
      expect(written, `the carried colour reached document x ${x}, outside the old layer`).toBeGreaterThan(
        WRITTEN_FROM_WHITE
      );
    }

    const upLeft = [
      { x: PATCH.left + 18, y: PATCH.top + 18 },
      { x: PATCH.left - 44, y: PATCH.top - 46 },
    ];
    const afterBoth = await stroke(page, upLeft, 30);
    for (const step of [10, 20, 30]) {
      // The point on the stroke's centre line `step` pixels left of the patch.
      const x = PATCH.left - step;
      const t = (upLeft[0]!.x - x) / (upLeft[0]!.x - upLeft[1]!.x);
      const point = { x, y: Math.round(upLeft[0]!.y + t * (upLeft[1]!.y - upLeft[0]!.y)) };
      expect(
        distance(pixel(afterBoth, point.x, point.y), WHITE),
        `the carried colour reached (${point.x}, ${point.y}), above and left of the old layer`
      ).toBeGreaterThan(WRITTEN_FROM_WHITE);
    }

    const reach = union(patch, union(strokeBox(rightward, GROWTH_SIZE), strokeBox(upLeft, GROWTH_SIZE)));
    expect(difference(afterBoth, base, reach, true).count, 'nothing outside the strokes and the patch changed').toBe(0);
    const workspace = page.getByTestId('workspace-container');
    await expect(workspace, 'the document did not grow').toHaveAttribute('data-fit-document-width', '800');
    await expect(workspace, 'the document did not grow').toHaveAttribute('data-fit-document-height', '600');

    await attachStrip(
      testInfo,
      'layer growth right, then up-left, at 100%',
      [
        { label: 'before', raster: base },
        { label: 'right', raster: afterRight },
        { label: 'up-left', raster: afterBoth },
      ],
      { left: reach.left - 4, top: reach.top - 4, right: reach.right + 4, bottom: reach.bottom + 4 }
    );

    // The layer, not only the composite: save the layered PSD and read its records.
    await openSaveDialog(page);
    await fillSaveDialog(page, 'smudge-growth', 'Photoshop PSD (layers)');
    const download = await submitSaveDialogForDownload(page, {
      label: 'Photoshop PSD (layers)',
      extension: '.psd',
      verification: 'container',
    });
    const saved = path.join(testInfo.outputDir, 'smudge-growth.psd');
    await download.saveAs(saved);
    // ag-psd needs an ImageData factory in Node; `e2e/psd-export-hardening.spec.ts` does the same.
    initializeCanvas(
      ((width: number, height: number) => ({ width, height }) as unknown as HTMLCanvasElement) as (
        width: number,
        height: number
      ) => HTMLCanvasElement,
      (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
        colorSpace: 'srgb' as const,
      })
    );
    const psd = readPsd(await readFile(saved), {
      useImageData: true,
      skipCompositeImageData: true,
      skipThumbnail: true,
    });
    const layers = psd.children ?? [];
    const smudged = layers.filter((layer) => (layer.right ?? 0) - (layer.left ?? 0) < DOCUMENT.width);
    expect(
      smudged,
      `one partial layer in ${JSON.stringify(layers.map((l) => [l.name, l.left, l.top, l.right, l.bottom]))}`
    ).toHaveLength(1);
    const layer = smudged[0]!;
    const bounds = { left: layer.left ?? 0, top: layer.top ?? 0, right: layer.right ?? 0, bottom: layer.bottom ?? 0 };
    testInfo.annotations.push({ type: 'smudged layer bounds (PSD)', description: JSON.stringify(bounds) });
    expect(bounds.left, 'the layer grew left').toBeLessThan(PATCH.left);
    expect(bounds.top, 'the layer grew up').toBeLessThan(PATCH.top);
    expect(bounds.right, 'the layer grew right').toBeGreaterThan(PATCH.left + PATCH.width);
    expect(bounds.bottom, 'no stroke reached below the patch, so the bottom edge is unchanged').toBe(
      PATCH.top + PATCH.height
    );
    expect(bounds.left, 'growth stops at the brush').toBeGreaterThanOrEqual(reach.left);
    expect(bounds.top, 'growth stops at the brush').toBeGreaterThanOrEqual(reach.top);
    expect(bounds.right, 'growth stops at the brush').toBeLessThanOrEqual(reach.right + 1);

    const image = layer.imageData;
    if (!image) throw new Error('the PSD layer carries no pixels');
    const alphaAt = (x: number, y: number) => image.data[((y - bounds.top) * image.width + (x - bounds.left)) * 4 + 3]!;
    const edgeHasInk = (xs: number[], ys: number[]) => xs.some((x) => ys.some((y) => alphaAt(x, y) > 0));
    const columns = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
    expect(edgeHasInk([bounds.left], columns(bounds.top, bounds.bottom)), 'the left edge is a written column').toBe(
      true
    );
    expect(
      edgeHasInk([bounds.right - 1], columns(bounds.top, bounds.bottom)),
      'the right edge is a written column'
    ).toBe(true);
    expect(edgeHasInk(columns(bounds.left, bounds.right), [bounds.top]), 'the top edge is a written row').toBe(true);
    expect(alphaAt(bounds.right - 6, bounds.top + 4), 'a grown pixel no stroke reached stays transparent').toBe(0);

    await undo(page);
    await undo(page);
    await expectDocument(page, base, 'undoing both strokes restores the pasted patch exactly');
    await redo(page);
    await redo(page);
    await expectDocument(page, afterBoth, 'redoing both strokes restores the grown layer exactly');

    const chooser = page.waitForEvent('filechooser');
    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-open-button').click();
    await acceptDiscardPromptIfPresent(page);
    await (await chooser).setFiles(saved);
    await expectDocument(page, afterBoth, 'the saved PSD reopens to the same pixels');
  });

  test('a stroke inside the layer, a cancelled stroke, and Strength 0 change nothing they should not', async ({
    page,
  }) => {
    await openBlankDocument(page);
    const base = await pasteRaster(page, textureRgba(PATCH.width, PATCH.height, 11), PATCH, PATCH);
    const patch = rectOf(PATCH);
    await selectSmudge(page, { size: GROWTH_SIZE, hardness: 100, strength: 100 });

    // A stroke wholly inside the layer changes the layer and nothing around it.
    const inside = await stroke(
      page,
      [
        { x: PATCH.left + 12, y: PATCH.top + 12 },
        { x: PATCH.left + 20, y: PATCH.top + 20 },
      ],
      10
    );
    expect(difference(inside, base, patch).count, 'the stroke changed the layer').toBeGreaterThan(0);
    expect(difference(inside, base, patch, true).count, 'a stroke inside the layer writes nothing outside it').toBe(0);

    // Cancel: the preview is shown, then the platform cancels the pointer.
    const across = [
      { x: PATCH.left + 14, y: PATCH.top + 16 },
      { x: PATCH.left + 86, y: PATCH.top + 16 },
    ];
    const surface = page.locator('.cursor-crosshair');
    await expect(surface).toHaveCount(1);
    await surface.evaluate((element) => {
      element.addEventListener(
        'pointerdown',
        (event) => {
          (window as Window & { __smudgePointerId?: number }).__smudgePointerId = (event as PointerEvent).pointerId;
        },
        { capture: true, once: true }
      );
    });
    await pressAndDrag(page, across, 20);
    await expect
      .poll(async () => sameRaster(await readDocument(page), inside), { message: 'the preview shows the stroke' })
      .toBe(false);
    const pointerId = await page.evaluate(() => (window as Window & { __smudgePointerId?: number }).__smudgePointerId);
    if (pointerId === undefined) throw new Error('the smudge pointer was not captured');
    await surface.evaluate((element, id) => {
      element.dispatchEvent(
        new PointerEvent('pointercancel', { pointerId: id, pointerType: 'mouse', bubbles: true, cancelable: true })
      );
    }, pointerId);
    await page.mouse.up();
    await expectDocument(page, inside, 'a cancelled stroke leaves the document as it was');
    // No history entry either: the next undo takes back the inside stroke, not the cancel.
    await undo(page);
    await expectDocument(page, base, 'the first undo after a cancel undoes the stroke before it');

    // Strength 0 moves nothing, even across the layer edge.
    await setStrength(page, 0);
    await pressAndDrag(page, across, 20);
    await page.mouse.up();
    await page.waitForTimeout(500);
    await expectDocument(page, base, 'a 0% stroke changes no pixel');
  });

  test('Sample All Layers smudges the visible picture from an empty layer, and plain Smudge cannot', async ({
    page,
  }) => {
    await openBlankDocument(page);
    const base = await pasteRaster(page, textureRgba(PATCH.width, PATCH.height, 11), PATCH, PATCH);
    // The paint goes on a NEW, empty layer above the pasted texture.
    await page.getByTestId('layers-new-layer-button').click();
    await selectSmudge(page, { size: GROWTH_SIZE, hardness: 100, strength: 100 });
    const sampleAllLayers = page.getByRole('checkbox', { name: 'Sample All Layers' });
    await expect(sampleAllLayers, 'Sample All Layers starts off').not.toBeChecked();

    const across = [
      { x: PATCH.left + 14, y: PATCH.top + 16 },
      { x: PATCH.left + 86, y: PATCH.top + 16 },
    ];
    const reach = strokeBox(across, GROWTH_SIZE);

    // Off: the empty layer has nothing to pick up, so the stroke changes no pixel.
    await pressAndDrag(page, across, 20);
    await page.mouse.up();
    await page.waitForTimeout(500);
    await expectDocument(page, base, 'smudging an empty layer without Sample All Layers changes nothing');

    // On: the colour under the brush comes from the layers below and lands on this one, past the
    // pasted texture's edge too.
    await sampleAllLayers.check();
    const painted = await stroke(page, across, 20);
    const texture = rectOf(PATCH);
    expect(difference(painted, base, reach).count, 'the stroke painted the picture it sampled').toBeGreaterThan(0);
    for (let x = texture.right + 10; x <= texture.right + 40; x += 1) {
      expect(
        distance(pixel(painted, x, PATCH.top + 16), WHITE),
        `the sampled colour reached document x ${x}, beyond the texture`
      ).toBeGreaterThan(WRITTEN_FROM_WHITE);
    }
    expect(difference(painted, base, reach, true).count, 'nothing outside the stroke changed').toBe(0);

    // One undoable step, and redo returns exactly the same pixels.
    await undo(page);
    await expectDocument(page, base, 'undo takes back the whole Sample All Layers stroke');
    await redo(page);
    await expectDocument(page, painted, 'redo replays the stroke to the same pixels');
  });
});

// DPR 2 also exposes a separate shared raster-staging defect (PEWORK-1148).
test.describe('Draw to Smudge on the automatically selected layer (PEWORK-1147)', () => {
  test.use({ deviceScaleFactor: 1 });
  test.describe.configure({ timeout: PAINT_TOOLS_TEST_TIMEOUT_MS });

  async function backing(page: Page): Promise<ImageDataResult> {
    const url = await getWorkspaceCanvas(page).evaluate((node) => (node as HTMLCanvasElement).toDataURL('image/png'));
    return await loadImageData(Buffer.from(url.split(',')[1]!, 'base64'));
  }

  async function expectBacking(page: Page, expected: ImageDataResult, message: string): Promise<void> {
    await expect
      .poll(async () => sameRaster(await backing(page), expected), {
        timeout: PIXEL_POLL_TIMEOUT_MS,
        intervals: [PIXEL_POLL_INTERVAL_MS],
        message,
      })
      .toBe(true);
  }

  async function changedAndSettled(page: Page, before: ImageDataResult, message: string): Promise<ImageDataResult> {
    let previous: ImageDataResult | undefined;
    let settled: ImageDataResult | undefined;
    await expect
      .poll(
        async () => {
          const next = await readDocument(page);
          const ready = !sameRaster(next, before) && previous !== undefined && sameRaster(next, previous);
          previous = next;
          if (ready) settled = next;
          return ready;
        },
        { timeout: PIXEL_POLL_TIMEOUT_MS, intervals: [PIXEL_POLL_INTERVAL_MS], message }
      )
      .toBe(true);
    return settled!;
  }

  for (const startOnLine of [false, true]) {
    test(`pulls ink when starting ${startOnLine ? 'on the line' : 'in blank space'}`, async ({ page }, testInfo) => {
      await openBlankDocument(page);
      const blank = await readDocument(page);
      await clickToolButton(page, 'draw');
      const line = [
        { x: 320, y: 300 },
        { x: 480, y: 300 },
      ];
      await pressAndDrag(page, line, 24);
      await page.mouse.up();
      const before = await changedAndSettled(page, blank, 'Draw commits visible ink');
      const beforeBacking = await backing(page);
      expect(distance(pixel(before, 400, 300), WHITE), 'the line crosses the test point').toBeGreaterThan(60);
      const activeName = page.getByTestId('layer-name').and(page.locator('[aria-pressed="true"]'));
      await expect(activeName).toHaveCount(1);
      const activeLayerId = await activeName
        .locator('xpath=ancestor::li[@data-layer-id]')
        .getAttribute('data-layer-id');
      expect(activeLayerId, 'Draw activates its new layer').toBeTruthy();

      // Switch tools directly. Do not select or edit a layer or change Smudge options.
      await clickToolButton(page, 'smudge');
      const switchDifference = difference(await readDocument(page), before);
      expect(
        switchDifference.count,
        `switching tools preserves the drawn image: ${JSON.stringify(switchDifference)}`
      ).toBe(0);
      const sampleAllLayers = page.getByRole('checkbox', { name: 'Sample All Layers' });
      const sampleAllLayersAvailable = (await sampleAllLayers.count()) > 0;
      // Older builds do not offer this option and always sample the active layer.
      if (sampleAllLayersAvailable) await expect(sampleAllLayers).not.toBeChecked();
      await expect(page.getByRole('checkbox', { name: 'Finger Painting' })).not.toBeChecked();
      await expect(activeName.locator('xpath=ancestor::li[@data-layer-id]')).toHaveAttribute(
        'data-layer-id',
        activeLayerId!
      );
      const options = Object.fromEntries(
        await Promise.all(
          ['Size', 'Hardness', 'Strength'].map(async (name) => [
            name,
            await page.getByRole('slider', { name }).inputValue(),
          ])
        )
      );
      const route = [
        { x: 400, y: startOnLine ? 300 : 270 },
        { x: 400, y: 345 },
      ];
      const destination = { left: 390, top: 320, right: 410, bottom: 345 };
      expect(pixel(before, 400, 330), 'the destination starts blank').toEqual(WHITE);
      await pressAndDrag(page, route, 24);
      const preview = await changedAndSettled(page, before, 'the held Smudge preview changes the drawn pixels');
      const previewBacking = await backing(page);
      await page.mouse.up();
      await expectDocument(page, preview, 'the committed Smudge matches the held preview');
      await expectBacking(page, previewBacking, 'every backing pixel matches the held preview');
      const committed = await readDocument(page);
      const committedBacking = await backing(page);
      const reach = strokeBox(route, Number(options.Size));
      const outside = difference(committed, before, reach, true);
      expect(outside.count, `outside the brush reach is unchanged: ${JSON.stringify(outside)}`).toBe(0);
      const ratio = committedBacking.width / DOCUMENT.width;
      const backingReach = {
        left: reach.left * ratio,
        top: reach.top * ratio,
        right: reach.right * ratio,
        bottom: reach.bottom * ratio,
      };
      expect(
        difference(committedBacking, beforeBacking, backingReach, true).count,
        'all backing pixels outside the stroke are unchanged'
      ).toBe(0);
      expect(distance(pixel(committed, 400, 330), WHITE), 'ink moves into previously blank space').toBeGreaterThan(10);
      const environment = await page.evaluate(() => ({
        dpr: window.devicePixelRatio,
        zoom: document.querySelector('[data-testid="workspace-container"]')?.getAttribute('data-view-effective-zoom'),
      }));
      testInfo.annotations.push({
        type: 'draw-smudge-evidence',
        description: JSON.stringify({
          build: process.env.GITHUB_SHA ?? process.env.PH_TEST_SOURCE_SHA ?? 'unknown',
          platform: process.platform,
          browser: page.context().browser()?.version(),
          project: testInfo.project.name,
          ...environment,
          activeLayerId,
          options,
          sampleAllLayers: sampleAllLayersAvailable ? false : 'unavailable',
          fingerPainting: false,
          line,
          route,
          changed: difference(committed, before),
          destination: difference(committed, before, destination),
        }),
      });
      await undo(page);
      await expectDocument(page, before, 'one undo restores the exact drawn image');
      await expectBacking(page, beforeBacking, 'one undo restores every drawn backing pixel');
      await undo(page);
      await expectDocument(page, blank, 'the next undo removes the Draw action');
      await redo(page);
      await expectDocument(page, before, 'redo restores Draw');
      await redo(page);
      await expectDocument(page, committed, 'redo restores the exact Smudge');
      await expectBacking(page, committedBacking, 'redo restores every smudged backing pixel');
    });
  }

  test('tracks two Draw layers through first Smudge, active-layer no-op, and explicit selection', async ({
    page,
  }, testInfo) => {
    await openBlankDocument(page);
    const historyRows = page.getByTitle('Click to go back to this state');
    const rows = page.getByTestId('layer-row');
    const activeName = page.locator('[data-testid="layer-name"][aria-pressed="true"]');

    const stableHistoryCount = async (): Promise<number> => {
      let previous = -1;
      let consecutiveMatches = 0;
      let stableCount = -1;
      await expect
        .poll(
          async () => {
            const count = await historyRows.count();
            consecutiveMatches = count === previous ? consecutiveMatches + 1 : 0;
            previous = count;
            if (consecutiveMatches >= 2) stableCount = count;
            return stableCount >= 0;
          },
          { timeout: PIXEL_POLL_TIMEOUT_MS, intervals: [PIXEL_POLL_INTERVAL_MS], message: 'history rows settle' }
        )
        .toBe(true);
      return stableCount;
    };

    const activeLayerId = async (): Promise<string> => {
      await expect(activeName).toHaveCount(1);
      const id = await activeName.locator('xpath=ancestor::li[@data-layer-id]').getAttribute('data-layer-id');
      if (!id) throw new Error('The active layer row has no stable layer id');
      return id;
    };
    const rowFor = (id: string) => page.locator(`[data-testid="layer-row"][data-layer-id="${id}"]`);
    const expectUnchangedAfterSettle = async (expected: ImageDataResult, message: string): Promise<void> => {
      let consecutiveMatches = 0;
      await expect
        .poll(
          async () => {
            consecutiveMatches = sameRaster(await readDocument(page), expected) ? consecutiveMatches + 1 : 0;
            return consecutiveMatches >= 3;
          },
          { timeout: PIXEL_POLL_TIMEOUT_MS, intervals: [PIXEL_POLL_INTERVAL_MS], message }
        )
        .toBe(true);
    };

    const draw = async (line: readonly DocPoint[], message: string) => {
      const historyBefore = await stableHistoryCount();
      const before = await readDocument(page);
      await clickToolButton(page, 'draw');
      await pressAndDrag(page, line, 24);
      await page.mouse.up();
      const committed = await changedAndSettled(page, before, `${message} commits visible ink`);
      expect(difference(committed, before).count, `${message} changes the composed pixels`).toBeGreaterThan(0);
      expect((await stableHistoryCount()) - historyBefore, `${message} is one history action`).toBe(1);
      const layerId = await activeLayerId();
      return { before, committed, layerId, changed: difference(committed, before) };
    };

    const smudge = async (route: readonly DocPoint[], targetLayerId: string, message: string) => {
      await clickToolButton(page, 'smudge');
      expect(await activeLayerId(), `${message} targets the selected layer`).toBe(targetLayerId);
      const sampleAllLayers = page.getByRole('checkbox', { name: 'Sample All Layers' });
      if ((await sampleAllLayers.count()) > 0) await expect(sampleAllLayers).not.toBeChecked();
      await expect(page.getByRole('checkbox', { name: 'Finger Painting' })).not.toBeChecked();
      const before = await readDocument(page);
      const beforeBacking = await backing(page);
      await pressAndDrag(page, route, 24);
      const preview = await changedAndSettled(page, before, `${message} preview changes pixels`);
      const previewBacking = await backing(page);
      await page.mouse.up();
      await expectDocument(page, preview, `${message} commit matches its held preview`);
      await expectBacking(page, previewBacking, `${message} commit matches every held preview backing pixel`);
      const committed = await readDocument(page);
      const committedBacking = await backing(page);
      const changed = difference(committed, before);
      expect(changed.count, `${message} changes composed pixels`).toBeGreaterThan(0);
      expect(difference(committedBacking, beforeBacking).count, `${message} changes backing pixels`).toBeGreaterThan(0);
      expect(await activeLayerId(), `${message} keeps its target selected`).toBe(targetLayerId);
      return { before, committed, committedBacking, changed };
    };

    await expect(rows).toHaveCount(1);
    const blank = await readDocument(page);
    const lineA = [
      { x: 320, y: 300 },
      { x: 480, y: 300 },
    ] as const;
    const routeA = [
      { x: 400, y: 270 },
      { x: 400, y: 345 },
    ] as const;
    const lineB = [
      { x: 520, y: 420 },
      { x: 680, y: 420 },
    ] as const;
    const routeB = [
      { x: 600, y: 390 },
      { x: 600, y: 465 },
    ] as const;

    const drawA = await draw(lineA, 'Draw A');
    expect(difference(drawA.committed, blank).bounds, 'Draw A publishes a bounded nonempty source').not.toBeNull();
    const smudgeA = await smudge(routeA, drawA.layerId, 'the first Smudge of A');
    await undo(page);
    await expectDocument(page, drawA.committed, 'one undo removes the first Smudge of A');
    await redo(page);
    await expectDocument(page, smudgeA.committed, 'one redo restores the first Smudge of A exactly');
    await expectBacking(page, smudgeA.committedBacking, 'redo restores the first Smudge backing pixels exactly');

    const drawB = await draw(lineB, 'Draw B');
    expect(drawB.layerId, 'separate Draw strokes create distinct layer identities').not.toBe(drawA.layerId);
    const smudgeB = await smudge(routeB, drawB.layerId, 'the Smudge of B');

    // Sample All Layers is off, so an A stroke while B is selected must not edit A. Record whether
    // the pixel-identical no-op still creates a history row; this ticket does not define that policy.
    expect(await activeLayerId(), 'B remains the selected target').toBe(drawB.layerId);
    const beforeUnselectedA = await readDocument(page);
    const beforeUnselectedABacking = await backing(page);
    const historyBeforeUnselectedA = await stableHistoryCount();
    await pressAndDrag(page, routeA, 24);
    await page.mouse.up();
    await expectUnchangedAfterSettle(beforeUnselectedA, 'A is unchanged while the blank B layer is selected');
    expect(
      sameRaster(await backing(page), beforeUnselectedABacking),
      'the unselected stroke changes no backing pixel'
    ).toBe(true);
    const historyAfterUnselectedA = await stableHistoryCount();
    const unselectedHistoryDelta = historyAfterUnselectedA - historyBeforeUnselectedA;
    expect(unselectedHistoryDelta, 'the unselected attempt adds at most one history row').toBeGreaterThanOrEqual(0);
    expect(unselectedHistoryDelta, 'the unselected attempt adds at most one history row').toBeLessThanOrEqual(1);

    // If the no-op has a history row, undo that pixel-identical row before undoing B's Smudge.
    await undo(page);
    await expectDocument(
      page,
      unselectedHistoryDelta === 1 ? smudgeB.committed : drawB.committed,
      'undo respects the observed no-op history row count'
    );
    if (unselectedHistoryDelta === 1) {
      await undo(page);
      await expectDocument(page, drawB.committed, 'the next undo removes B Smudge');
    }
    await redo(page);
    await expectDocument(page, smudgeB.committed, 'redo restores B Smudge exactly');
    await expectBacking(page, smudgeB.committedBacking, 'redo restores B Smudge backing pixels exactly');

    const rowA = rowFor(drawA.layerId);
    const rowB = rowFor(drawB.layerId);
    await rowA.click({ position: { x: 48, y: 16 } });
    await page.mouse.move(0, 0);
    await expect(rowA.getByTestId('layer-name')).toHaveAttribute('aria-pressed', 'true');
    await expect(rowB.getByTestId('layer-name')).not.toHaveAttribute('aria-pressed', 'true');
    const historyBeforeSelectedA = await stableHistoryCount();
    const selectedSmudgeA = await smudge(routeA, drawA.layerId, 'explicitly selected A Smudge');
    const selectedHistoryDelta = (await stableHistoryCount()) - historyBeforeSelectedA;
    await undo(page);
    await expectDocument(page, smudgeB.committed, 'one undo removes only the explicitly selected A Smudge');
    await redo(page);
    await expectDocument(page, selectedSmudgeA.committed, 'one redo restores the exact selected A Smudge');
    await expectBacking(page, selectedSmudgeA.committedBacking, 'redo restores selected A backing pixels exactly');

    const environment = await page.evaluate(() => ({
      dpr: window.devicePixelRatio,
      zoom: document.querySelector('[data-testid="workspace-container"]')?.getAttribute('data-view-effective-zoom'),
    }));
    testInfo.annotations.push({
      type: 'draw-smudge-layer-sequence',
      description: JSON.stringify({
        build: process.env.GITHUB_SHA ?? process.env.PH_TEST_SOURCE_SHA ?? 'unknown',
        platform: process.platform,
        browser: page.context().browser()?.version(),
        project: testInfo.project.name,
        ...environment,
        layerA: drawA.layerId,
        layerB: drawB.layerId,
        drawA: drawA.changed,
        smudgeA: smudgeA.changed,
        drawB: drawB.changed,
        smudgeB: smudgeB.changed,
        selectedSmudgeA: selectedSmudgeA.changed,
        unselectedHistoryDelta,
        selectedHistoryDelta,
        historyRowsAfterUnselectedA: historyAfterUnselectedA,
      }),
    });
  });
});
