import { expect, test, type Page } from './fixtures/extended-test';
import { documentToCanvasOffset, drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import {
  BLUE,
  B_POINT,
  buildTwoLayers,
  CYAN,
  expectLayers,
  RED,
  settledHistoryCount,
  SIZE,
  YELLOW,
} from './helpers/filter-gallery-layers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

const rows = (page: Page) => page.getByTitle('Click to go back to this state');
const workspace = (page: Page) => page.getByTestId('workspace-container');

/** Read the real Store's positions for the two fixture layers. */
async function layerPositions(page: Page, layerA: string, layerB: string) {
  return page.evaluate(
    ({ a, b }) => {
      type Position = { x: number; y: number; width: number; height: number };
      type State = { layers: Record<string, { pos: Position }> };
      type Fiber = { child: Fiber | null; sibling: Fiber | null; memoizedProps?: { value?: unknown } | null };
      const root = document.getElementById('root') as unknown as Record<string, Fiber>;
      const key = Object.keys(root).find((name) => name.startsWith('__reactContainer'));
      if (!key) throw new Error('React root was not found');
      const queue: (Fiber | null)[] = [root[key]!];
      while (queue.length) {
        const fiber = queue.pop();
        if (!fiber) continue;
        const value = fiber.memoizedProps?.value;
        if (Array.isArray(value) && typeof value[0]?.getCurrentState === 'function') {
          const layers = (value[0].getCurrentState() as State).layers;
          if (layers?.[a] && layers[b]) return { a: layers[a].pos, b: layers[b].pos };
        }
        queue.push(fiber.child, fiber.sibling);
      }
      throw new Error('fixture layers were not found in the Store');
    },
    { a: layerA, b: layerB }
  );
}

/** Read document points outside the two layers' overlap from the real canvas backing. */
async function nonOverlappingPoints(page: Page) {
  return getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const ratio = window.devicePixelRatio;
    if (canvas.width !== 64 * ratio || canvas.height !== 64 * ratio)
      throw new Error('unexpected document backing size');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('document canvas has no 2D context');
    const at = (x: number) =>
      Array.from(context.getImageData(Math.floor(x * ratio), Math.floor(32 * ratio), 1, 1).data).slice(0, 3);
    return { originalLayer: at(4), gap: at(12) };
  });
}

async function overlay(page: Page) {
  return page.getByTestId('tool-overlay-canvas').evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const { width, height } = canvas;
    const data = canvas.getContext('2d')!.getImageData(0, 0, width, height).data;
    let painted = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i]) painted++;
    return { width, height, painted, pixels: canvas.toDataURL() };
  });
}

test('Enter and Escape on a rail flyout leave the Crop draft and frame intact', async ({ page }) => {
  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  await clickToolButton(page, 'crop');
  await drawLine(page, (await canvas.boundingBox())!, 120, 120, 320, 260, { steps: 8 });
  const apply = page.getByRole('button', { name: 'Apply', exact: true });
  await expect(apply).toBeEnabled();
  const before = await rows(page).count();
  const outline = page.getByTestId('crop-selection-outline');
  await expect(outline).toBeVisible();
  const draft = await outline.boundingBox();
  const frame = await canvas.evaluate((el) => (el as HTMLCanvasElement).toDataURL());
  const tile = page.getByTestId('tool-button-freehand-lasso');
  await tile.focus();
  await page.keyboard.press('Enter');
  await expect(tile).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('[data-toolbar-flyout] [role=menuitemradio]').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(tile).toBeFocused();
  await expect(apply).toBeEnabled();
  await expect(rows(page)).toHaveCount(before);
  expect(await outline.boundingBox()).toEqual(draft);
  expect((await canvas.evaluate((el) => (el as HTMLCanvasElement).toDataURL())) === frame).toBe(true);
  await workspace(page).focus();
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveCount(before + 1);
});

test('More takes Escape before Magnetic Lasso, then a canvas Escape clears the path', async ({ page }) => {
  await page.setViewportSize({ width: 1420, height: 800 });
  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  await openToolFlyout(page, 'freehand-lasso');
  await selectFromFlyout(page, { toolName: 'feather-magnetic-lasso', label: 'Magnetic Lasso Tool' });
  const box = (await canvas.boundingBox())!;
  const before = await rows(page).count();
  for (const [x, y] of [
    [0.38, 0.38],
    [0.6, 0.4],
    [0.56, 0.62],
  ] as const) {
    await page.mouse.click(box.x + x * box.width, box.y + y * box.height);
  }
  const more = page.getByRole('button', { name: 'More options' });
  await more.click();
  const slider = page.getByRole('slider', { name: /^Smooth \d+(?:\.\d+)?px$/ });
  await expect(slider).toBeVisible();
  expect(await slider.evaluate((el) => !!el.closest('[data-bar-overflow]'))).toBe(true);
  await slider.focus();
  await expect(slider).toBeFocused();
  const draft = await overlay(page);
  expect(draft.painted).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await expect(more).toBeFocused();
  await expect(rows(page)).toHaveCount(before);
  expect((await overlay(page)).pixels === draft.pixels).toBe(true);
  await workspace(page).focus();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await overlay(page)).painted).toBe(0);
  await expect(rows(page)).toHaveCount(before);
});

test('layer rename retains typing and Escape while a polygon waits for canvas Enter', async ({ page }) => {
  await page.goto('/');
  const canvas = getWorkspaceCanvas(page);
  await expect(canvas).toBeVisible();
  await openToolFlyout(page, 'freehand-lasso');
  await selectFromFlyout(page, { toolName: 'polygonal-lasso', label: 'Polygonal Lasso Tool' });
  const box = (await canvas.boundingBox())!;
  for (const [x, y] of [
    [0.35, 0.35],
    [0.65, 0.35],
    [0.6, 0.65],
  ] as const) {
    await page.mouse.click(box.x + x * box.width, box.y + y * box.height);
  }
  const name = page.getByTestId('layer-name').first();
  const original = await name.innerText();
  const before = await rows(page).count();
  await name.dblclick();
  await expect(name).toHaveAttribute('contenteditable', 'true');
  await expect(name).toBeFocused();
  const draft = await overlay(page);
  expect(draft.painted).toBeGreaterThan(0);
  await page.keyboard.press('Control+a');
  await page.keyboard.type('oo');
  await page.keyboard.press('Backspace');
  await expect(name).toHaveText('o');
  await page.keyboard.press('Escape');
  await expect(name).toHaveText(original);
  await expect(name).toHaveAttribute('contenteditable', 'false');
  await expect(rows(page)).toHaveCount(before);
  expect((await overlay(page)).pixels === draft.pixels).toBe(true);
  await workspace(page).focus();
  await page.keyboard.press('Enter');
  await expect(rows(page)).toHaveCount(before + 1);
});

test('a held toolbar Space cannot start Hand after focus moves to the canvas', async ({ page }) => {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, 'draw');
  const area = workspace(page);
  await expect(area).toBeFocused();
  const control = page.getByTestId('toolbar-layout-toggle');
  const hand = page.getByTestId('hand-tool-area');
  await control.focus();
  await expect(control).toBeFocused();
  const before = await rows(page).count();
  await page.keyboard.down('Space');
  await area.focus();
  // Playwright sets repeat on a second down of the same physical key.
  await page.keyboard.down('Space');
  await expect(hand).toHaveCount(0);
  await page.keyboard.up('Space');
  await expect(area).toBeFocused();
  await page.keyboard.down('Space');
  await expect(hand).toBeVisible();
  await control.focus();
  await page.keyboard.up('Space');
  await expect(hand).toHaveCount(0);
  await expect(rows(page)).toHaveCount(before);
});

test('releasing Control first cannot turn a layer arrangement into a brush size scrub', async ({ page }) => {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const layers = page.getByTestId('layer-row');
  // Give the chosen layer two possible forward moves so a second move is observable.
  for (let i = 0; i < 3; i++) await page.getByTestId('layers-new-layer-button').click();
  await expect(layers).toHaveCount(4);
  const order = () => layers.evaluateAll((elements) => elements.map((el) => el.getAttribute('data-layer-id')));
  const [top, middle, chosen, background] = await order();
  const name = layers.nth(2).getByTestId('layer-name');
  await name.click();
  await expect(name).toHaveAttribute('aria-pressed', 'true');
  await clickToolButton(page, 'brush');
  await expect(workspace(page)).toBeFocused();
  const size = page.getByRole('slider', { name: /^Size/ });
  const initial = Number(await size.inputValue());
  const before = await rows(page).count();

  await page.keyboard.down('Control');
  await page.keyboard.down('BracketRight');
  await expect.poll(order).toEqual([top, chosen, middle, background]);
  await page.keyboard.down('BracketRight');
  await page.keyboard.up('Control');
  await page.keyboard.down('BracketRight');
  await page.keyboard.down('BracketRight');
  await page.keyboard.up('BracketRight');
  await expect(size).toHaveValue(String(initial));
  expect(await order()).toEqual([top, chosen, middle, background]);
  await expect(rows(page)).toHaveCount(before + 1);

  await page.keyboard.down('BracketRight');
  await expect(size).toHaveValue(String(initial + 1));
  await page.keyboard.down('BracketRight');
  await expect(size).toHaveValue(String(initial + 2));
  await page.keyboard.up('BracketRight');
  await expect(rows(page)).toHaveCount(before + 1);
});

test('a held Move arrow stays with the original layer across canvas Auto-Select', async ({ page }, testInfo) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS * 2);
  const { a, b } = await buildTwoLayers(page, testInfo);
  await clickToolButton(page, 'reposition');
  await expect(page.getByRole('checkbox', { name: 'Auto-Select' })).toBeChecked();
  const before = await settledHistoryCount(page);

  // The two 28px-wide copies each cover their centre until moved by 20px.
  await page.keyboard.down('Shift');
  await page.keyboard.down('ArrowLeft');
  await expect(rows(page)).toHaveCount(before + 1);
  await page.keyboard.down('ArrowLeft');
  await expect(rows(page)).toHaveCount(before + 2);
  await expectLayers(page, { a: RED, b: YELLOW }, 'the original press and repeat moved only A');
  const afterFirstPress = await layerPositions(page, a, b);
  await expect.poll(() => nonOverlappingPoints(page)).toEqual({ originalLayer: [...CYAN], gap: [...RED] });

  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('the workspace canvas has no box');
  const point = documentToCanvasOffset(box, B_POINT.x, B_POINT.y, SIZE);
  await page.mouse.click(box.x + point.x, box.y + point.y);
  await page.keyboard.down('ArrowLeft');
  await page.keyboard.down('ArrowLeft');
  await page.keyboard.up('ArrowLeft');
  expect(await settledHistoryCount(page)).toBe(before + 2);
  await expectLayers(page, { a: RED, b: YELLOW }, 'the old press did not follow Auto-Select to B');
  expect(await layerPositions(page, a, b)).toEqual(afterFirstPress);

  await page.keyboard.down('ArrowLeft');
  await expect(rows(page)).toHaveCount(before + 3);
  await page.keyboard.down('ArrowLeft');
  await page.keyboard.up('ArrowLeft');
  await page.keyboard.up('Shift');
  await expect(rows(page)).toHaveCount(before + 4);
  // B spans x=34..62 before moving. At -20 it covers A's sample at
  // x=16 and exposes the blue background at its own sample at x=48.
  await expectLayers(page, { a: YELLOW, b: BLUE }, 'a new press and repeat move B over the first sample');
  await expect.poll(() => nonOverlappingPoints(page)).toEqual({ originalLayer: [...CYAN], gap: [...RED] });
  await expect
    .poll(() => layerPositions(page, a, b))
    .toEqual({
      a: afterFirstPress.a,
      b: { ...afterFirstPress.b, x: afterFirstPress.b.x - 20 },
    });
});
