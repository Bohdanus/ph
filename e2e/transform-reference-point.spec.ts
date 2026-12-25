import { expect, test, type Page } from './fixtures/extended-test';
import { DEFAULT_DOCUMENT_SIZE, drawLineFromDocument, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * Transform's reference point on real pixels. The fixture is a rectangle twice as wide as it is tall, off centre
 * in the document, and every assertion reads the compositor canvas in document pixels.
 */

type Point = { x: number; y: number };
type Box = { left: number; top: number; right: number; bottom: number };

const FROM = { x: 200, y: 150 };
const TO = { x: 360, y: 230 };
/** A shape layer's box is its ink plus one pixel of antialiasing room on each side. */
const LAYER_PADDING = 1;
/** Antialiasing and the fractional drag; two reference points land tens of pixels apart. */
const TOLERANCE = 3;

/** The bounding box of the dark pixels, in document pixels. */
async function readInk(page: Page): Promise<Box> {
  return getWorkspaceCanvas(page).evaluate((element, documentWidth) => {
    const canvas = element as HTMLCanvasElement;
    const { data, width, height } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const box = { left: width, top: height, right: 0, bottom: 0 };
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = (y * width + x) * 4;
        if (data[at + 3]! === 0 || data[at]! > 100 || data[at + 1]! > 100 || data[at + 2]! > 100) continue;
        box.left = Math.min(box.left, x);
        box.top = Math.min(box.top, y);
        box.right = Math.max(box.right, x + 1);
        box.bottom = Math.max(box.bottom, y + 1);
      }
    }
    const scale = canvas.width / documentWidth;
    return { left: box.left / scale, top: box.top / scale, right: box.right / scale, bottom: box.bottom / scale };
  }, DEFAULT_DOCUMENT_SIZE.width);
}

/** A digest of every composited pixel. */
async function readPixels(page: Page): Promise<number> {
  return getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    return data.reduce((hash, value) => Math.imul(hash ^ value, 16777619) >>> 0, 2166136261);
  });
}

async function expectInk(page: Page, expected: Box): Promise<void> {
  await expect
    .poll(async () => {
      const ink = await readInk(page);
      const off = (['left', 'top', 'right', 'bottom'] as const).filter(
        (edge) => Math.abs(ink[edge] - expected[edge]) > TOLERANCE
      );
      return off.length === 0 ? 'match' : JSON.stringify({ ink, expected });
    })
    .toBe('match');
}

/** Draws the rectangle, opens Transform and returns where the ink starts out. */
async function setUp(page: Page): Promise<Box> {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await clickToolButton(page, 'shape');
  await drawLineFromDocument(page, box, FROM.x, FROM.y, TO.x, TO.y);
  await expect.poll(async () => (await readInk(page)).right).toBeGreaterThan(FROM.x);
  const ink = await readInk(page);
  expect(ink.right - ink.left).toBeGreaterThan(150);
  expect(ink.bottom - ink.top).toBeLessThan(100);
  await page.getByTestId('header-edit-menu-button').click();
  await page.getByTestId('edit-menu-free-transform-button').click();
  await expect(page.locator('#rotate-slider')).toBeVisible();
  return ink;
}

const picker = (page: Page) => page.getByRole('radiogroup', { name: 'Reference point location' });
const referencePoint = (page: Page, name: string) => picker(page).getByRole('radio', { name, exact: true });

/** The box of the ink's four corners after `map`, which acts about a point of the layer's box. */
function mapped(ink: Box, fraction: Point, map: (point: Point, pivot: Point) => Point): Box {
  const pivot = {
    x: ink.left - LAYER_PADDING + fraction.x * (ink.right - ink.left + 2 * LAYER_PADDING),
    y: ink.top - LAYER_PADDING + fraction.y * (ink.bottom - ink.top + 2 * LAYER_PADDING),
  };
  const corners = [ink.left, ink.right].flatMap((x) => [ink.top, ink.bottom].map((y) => map({ x, y }, pivot)));
  const xs = corners.map(({ x }) => x);
  const ys = corners.map(({ y }) => y);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

const CASES: readonly {
  name: string;
  pick: string | null;
  fraction: Point;
  gesture: (page: Page) => Promise<unknown>;
  map: (point: Point, pivot: Point) => Point;
}[] = [
  {
    name: 'scales about the top left',
    pick: 'Top left',
    fraction: { x: 0, y: 0 },
    gesture: (page) => page.locator('#resize-x-slider').fill('200'),
    map: ({ x, y }, pivot) => ({ x: pivot.x + 2 * (x - pivot.x), y }),
  },
  {
    name: 'rotates about the bottom right',
    pick: 'Bottom right',
    fraction: { x: 1, y: 1 },
    gesture: (page) => page.getByRole('button', { name: 'Rotate 90° Right' }).click(),
    map: ({ x, y }, pivot) => ({ x: pivot.x - (y - pivot.y), y: pivot.y + (x - pivot.x) }),
  },
  {
    name: 'skews about the top edge',
    pick: 'Top',
    fraction: { x: 0.5, y: 0 },
    gesture: (page) => page.locator('#skew-x-slider').fill('45'),
    map: ({ x, y }, pivot) => ({ x: x + (y - pivot.y), y }),
  },
  {
    name: 'scales about the centre by default',
    pick: null,
    fraction: { x: 0.5, y: 0.5 },
    gesture: (page) => page.locator('#resize-y-slider').fill('200'),
    map: ({ x, y }, pivot) => ({ x, y: pivot.y + 2 * (y - pivot.y) }),
  },
];

test.describe('Transform reference point', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });
  test.use({ viewport: { width: 1600, height: 1200 } });

  for (const { name, pick, fraction, gesture, map } of CASES) {
    test(name, async ({ page }) => {
      const ink = await setUp(page);
      if (pick) await referencePoint(page, pick).check();
      await expect(referencePoint(page, pick ?? 'Center')).toBeChecked();
      // Choosing a point edits nothing.
      await expectInk(page, ink);

      await gesture(page);
      await expectInk(page, mapped(ink, fraction, map));

      await getUndoButton(page).click();
      await expectInk(page, ink);
    });
  }

  test('preview, commit, undo and redo show the same pixels', async ({ page }) => {
    await setUp(page);
    const toolbar = (await page.getByRole('region', { name: 'transform tool options' }).boundingBox())!;
    const grid = (await picker(page).boundingBox())!;
    expect(grid.y).toBeGreaterThanOrEqual(toolbar.y);
    expect(grid.y + grid.height).toBeLessThanOrEqual(toolbar.y + toolbar.height);
    await referencePoint(page, 'Top right').check();
    const drawn = await readPixels(page);

    // `input` alone is a drag in progress; `change` is the release that commits it.
    const slider = page.locator('#rotate-slider');
    await slider.evaluate((element: HTMLInputElement) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, '35');
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect.poll(() => readPixels(page)).not.toBe(drawn);
    const previewed = await readPixels(page);
    await slider.dispatchEvent('change');
    await expect.poll(() => readPixels(page)).toBe(previewed);

    await getUndoButton(page).click();
    await expect.poll(() => readPixels(page)).toBe(drawn);
    await getRedoButton(page).click();
    await expect.poll(() => readPixels(page)).toBe(previewed);
    await expect(getRedoButton(page)).toBeDisabled();
  });
});
