import { expect, test, type Locator, type Page } from './fixtures/extended-test';
import {
  drawLine,
  getColorAtPoint,
  getWorkspaceCanvas,
  loadImageData,
  viewportClip,
  type ViewportClip,
} from './helpers/canvas-helpers';
import { waitForCanvasPixels } from './helpers/canvas-redraw';
import { cssPointToImage } from './helpers/screenshot-scale';
import { captureCanvasScreenshot } from './helpers/cdp-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';
import { setForegroundColor } from './helpers/color-helpers';

import { DEFAULT_TEST_TIMEOUT_MS, SEQUENTIAL_LAYER_TEST_TIMEOUT_MS } from './helpers/timeouts';
/** Canvas-relative point where the three strokes cross; used for pixel sampling. */
const LAYER_OVERLAP_X = 300;
const LAYER_OVERLAP_Y = 260;
/**
 * Half-width of the window sampled at the overlap point, in CSS pixels.
 *
 * The same radius `getColorAtPoint` defaults to, and the reason it is named rather than left
 * implicit: the clip is built from it, so the sample window and the captured region are the same
 * size and the clip cannot be narrowed past the window that is averaged inside it.
 */
const OVERLAP_SAMPLE_RADIUS = 5;
/** The tooltip every History row carries, which is the only handle the rows have. */
const HISTORY_ROW_TITLE = 'Click to go back to this state';
/**
 * The product's own spelling of a reorder entry: `REORDER_ACTION = 'reorder layers'`
 * (`src/util/constants.ts`), LOWER CASE. `HistoryTab` renders it through a CSS `capitalize`
 * class, so it only ever APPEARS capitalised - which is why a locator may not be written
 * against the rendered form. Matched case-insensitively for that reason, and deliberately
 * not written as "Reorder Layers": that string is nowhere in `src/`, so it would resolve
 * only through `getByText`'s case-insensitive substring match, and a restyle that dropped
 * the `capitalize` class would turn this into a locator error rather than a product signal.
 */
const REORDER_ENTRY = /reorder layers/i;
/** The product's own spelling of a delete entry: `REMOVE_ACTION = 'remove layer'` (`src/util/constants.ts`). */
const REMOVE_ENTRY = /remove layer/i;
type PointerTraceEntry = {
  type: string;
  pointerId: number;
  pointerType: string;
  isPrimary: boolean;
  time: number;
  hitLayerId: string | null;
};
type TraceWindow = Window & {
  __tabletLayerPointerTrace?: PointerTraceEntry[];
  __clearTabletLayerPointerTrace?: () => void;
};
type DragOverTraceWindow = Window & {
  __layerDragOverEvent?: Event;
  __captureLayerDragOver?: EventListener;
};

async function dispatchDragOverAndExpectPrevented(page: Page, target: Locator, eventInit: object): Promise<void> {
  await page.evaluate(() => {
    const traceWindow = window as DragOverTraceWindow;
    traceWindow.__layerDragOverEvent = undefined;
    traceWindow.__captureLayerDragOver = (event) => {
      traceWindow.__layerDragOverEvent = event;
    };
    // Capture the dispatched event before the application stops propagation; its
    // defaultPrevented value is checked after all dragover handlers have run.
    document.addEventListener('dragover', traceWindow.__captureLayerDragOver, { capture: true, once: true });
  });

  try {
    await target.dispatchEvent('dragover', { ...eventInit, cancelable: true });
    const defaultPrevented = await page.evaluate(
      () => (window as DragOverTraceWindow).__layerDragOverEvent?.defaultPrevented ?? false
    );
    expect(defaultPrevented, 'a valid layer dragover must prevent the browser from rejecting its drop').toBe(true);
  } finally {
    await page.evaluate(() => {
      const traceWindow = window as DragOverTraceWindow;
      if (traceWindow.__captureLayerDragOver) {
        document.removeEventListener('dragover', traceWindow.__captureLayerDragOver, true);
      }
      delete traceWindow.__layerDragOverEvent;
      delete traceWindow.__captureLayerDragOver;
    });
  }
}

test.describe('Layers', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
  });

  // layers change order and are deleted sequentially
  test('layers change order and are deleted sequentially', async ({ page }, testInfo) => {
    test.setTimeout(SEQUENTIAL_LAYER_TEST_TIMEOUT_MS);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const layerRows = page.getByTitle('Drag to reorder');
    const layerRow = (name: string) => layerRows.filter({ hasText: name });
    const capture = async (name: string) => {
      return captureCanvasScreenshot(page, box, testInfo, name);
    };
    /**
     * Samples the overlap point from a capture. The CSS point is converted to image pixels
     * with the repo's single scaling rule (screenshot-scale.ts) rather than by dividing by
     * devicePixelRatio, so device-pixel captures stay correct without that assumption.
     */
    const sampleOverlap = async (
      screenshot: Buffer,
      radius?: number,
      options?: { ignoreNearWhite?: boolean; nearWhiteThreshold?: number }
    ) => {
      const image = await loadImageData(screenshot);
      const point = cssPointToImage(image, box, { x: box.x + LAYER_OVERLAP_X, y: box.y + LAYER_OVERLAP_Y });
      return getColorAtPoint(image, Math.round(point.x), Math.round(point.y), radius, options);
    };
    const draw = async (color: string, start: { x: number; y: number }, end: { x: number; y: number }) => {
      await clickToolButton(page, 'draw');
      // verifySwatch asserts the store picked up the color the draw tool will stroke with.
      await setForegroundColor(page, color, true);

      await drawLine(page, box, start.x - box.x, start.y - box.y, end.x - box.x, end.y - box.y, { steps: 15 });
    };
    const moveToTop = async (sourceName: string, targetName: string) => {
      const source = layerRow(sourceName);
      const target = layerRow(targetName);
      const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
      const targetBox = await target.boundingBox();
      if (!targetBox) throw new Error(`Layer row ${targetName} not found`);
      await source.dispatchEvent('dragstart', { dataTransfer });
      await expect(source.locator('xpath=..')).toHaveCSS('opacity', '0.17');
      await target.dispatchEvent('dragover', { dataTransfer, clientY: targetBox.y + 5 });
      const dropIndicator = target.locator('xpath=..').locator('.bg-blue-500');
      await expect(dropIndicator).toBeVisible();
      // The first dragover renders the drop target. A second event sees that committed state
      // and calls preventDefault, as the browser's native drag event stream would.
      await dispatchDragOverAndExpectPrevented(page, target, { dataTransfer, clientY: targetBox.y + 5 });
      await target.dispatchEvent('drop', { dataTransfer, clientY: targetBox.y + 5 });
      await source.dispatchEvent('dragend', { dataTransfer });
      // The drop is applied asynchronously: the moved layer only reaches the top of the
      // panel list once the reorder lands, so wait on row order instead of a fixed sleep.
      await expect(layerRows.first()).toContainText(sourceName);
    };
    const removeLayer = async (name: string) => {
      const row = layerRow(name);
      await row.click();
      await page.getByTestId('layers-delete-active-button').click();
      await page.getByTestId('confirm-dialog-confirm-button').click();
      await expect(row).toHaveCount(0);
    };
    const removeAndCapture = async (name: string, screenshotName: string) => {
      await removeLayer(name);
      return capture(screenshotName);
    };

    await draw('#000000', { x: box.x + 180, y: box.y + 180 }, { x: box.x + 420, y: box.y + 340 }); // draw 2, bottom
    await draw('#ff0000', { x: box.x + 420, y: box.y + 180 }, { x: box.x + 180, y: box.y + 340 }); // draw 3
    await draw('#00aa00', { x: box.x + 160, y: box.y + 260 }, { x: box.x + 440, y: box.y + 260 }); // draw 4, top

    const initialScreenshot = await capture('layers-initial');
    const initialColor = await sampleOverlap(initialScreenshot);
    expect(initialColor, 'Expected green at overlap point').toBeTruthy();
    expect(initialColor!.green).toBeGreaterThan(initialColor!.red * 1.5);
    expect(initialColor!.green).toBeGreaterThan(initialColor!.blue * 1.5);

    await moveToTop('draw 2', 'draw 4');
    // ONE DRAG IS ONE HISTORY ENTRY, and the COUNT is that claim - not the visibility of a
    // single row. A drag that wrote its entry twice, or wrote one per pointermove, still
    // leaves a reorder row on screen, so `toBeVisible()` on one of them passes and the
    // timeline is silently longer than the gesture that made it. The row is matched by the
    // product's own lowercase string (see `REORDER_ENTRY`), and through the tooltip every
    // History row shares rather than through the rendered text.
    await expect(
      page.getByTitle(HISTORY_ROW_TITLE).filter({ hasText: REORDER_ENTRY }),
      'one drag is one history entry'
    ).toHaveCount(1);
    const blackTopScreenshot = await capture('layers-black-top');
    const blackTopColor = await sampleOverlap(blackTopScreenshot);
    expect(blackTopColor, 'Expected black at overlap point').toBeTruthy();
    expect(blackTopColor!.red).toBeLessThan(70);
    expect(blackTopColor!.green).toBeLessThan(70);
    expect(blackTopColor!.blue).toBeLessThan(70);

    await moveToTop('draw 3', 'draw 2');
    const redTopScreenshot = await capture('layers-red-top');
    const redTopColor = await sampleOverlap(redTopScreenshot);
    expect(redTopColor, 'Expected red at overlap point').toBeTruthy();
    expect(redTopColor!.red).toBeGreaterThan(redTopColor!.green * 1.5);
    expect(redTopColor!.red).toBeGreaterThan(redTopColor!.blue * 1.5);
    expect(redTopColor!.red).toBeGreaterThan(100);

    const removeRedScreenshot = await removeAndCapture('draw 3', 'layers-remove-red');
    const removeRedColor = await sampleOverlap(removeRedScreenshot);
    expect(removeRedColor, 'Expected black after removing red').toBeTruthy();
    expect(removeRedColor!.red).toBeLessThan(70);
    expect(removeRedColor!.green).toBeLessThan(70);
    expect(removeRedColor!.blue).toBeLessThan(70);

    const removeBlackScreenshot = await removeAndCapture('draw 2', 'layers-remove-black');
    const removeBlackColor = await sampleOverlap(removeBlackScreenshot);
    expect(removeBlackColor, 'Expected green after removing black').toBeTruthy();
    expect(removeBlackColor!.green).toBeGreaterThan(removeBlackColor!.red * 1.5);
    expect(removeBlackColor!.green).toBeGreaterThan(removeBlackColor!.blue * 1.5);

    const removeGreenScreenshot = await removeAndCapture('draw 4', 'layers-remove-green');
    const removeGreenColor = await sampleOverlap(removeGreenScreenshot, 5, { ignoreNearWhite: true });
    expect(removeGreenColor).toBeNull();

    // Nothing is read from a capture here, so take none: it would cost a CDP session,
    // a PNG write and an attachment for a screenshot nothing asserts on.
    await removeLayer('Blank 1');
  });

  /**
   * Visibility and order are SEPARATE fields on a layer, and the suite covers each alone -
   * `layers-panel.spec.ts:362` hides a layer and `:387` makes the hide a history entry, while
   * the test above reorders layers three times - but nothing covers what happens when the two
   * are combined. That intersection is where a reordering implementation is most likely to go
   * wrong: a reorder that rebuilds each row from a serialised snapshot, rather than moving the
   * existing layer objects, silently drops a field it does not itself read.
   *
   * So this asserts the interaction in both directions, and each direction is a distinct claim:
   *
   *   - a HIDDEN layer dragged to the top must still be hidden - a snapshot rebuild that loses
   *     `visible` would repaint it, and the overlap point would go from bare to the hidden
   *     layer's own colour;
   *   - a VISIBLE layer hidden AFTER being dragged must stay hidden - the reverse order, which
   *     catches a flag written to the wrong row once rows and layers are out of step.
   *
   * Reading the composite rather than the eye icon is the point: `layers-panel.spec.ts:200`
   * makes the same argument for the single-layer case, and an icon assertion here would read
   * the button the test just clicked rather than the canvas the user looks at.
   */
  test('a layer keeps its hidden state across a reorder', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const layerRows = page.getByTitle('Drag to reorder');
    const layerRow = (name: string) => layerRows.filter({ hasText: name });
    /** The button states the ACTION it will take, so its name is how hidden-ness is read. */
    const visibilityButton = (name: string) => layerRow(name).getByRole('button', { name: /^(Hide|Show) layer$/ });

    /**
     * Waits until the overlap point reads as `matches`, then returns that colour.
     *
     * A poll rather than a capture-then-read, and the difference is the whole reason this test
     * can be trusted: hiding a layer re-renders the panel row and repaints the canvas from the
     * same state change, and those are two different subscribers, so the row's accessible name
     * can already say "Show layer" while the canvas still holds the old composite. Reading the
     * pixel straight after the row assertion is a coin flip on that ordering. Going through
     * `waitForCanvasPixels` also means the assertion is about the value it wants rather than
     * about a frame it happened to catch.
     *
     * The clip is centred on the overlap point, so the centre of the returned image IS that
     * point at any capture scale - no devicePixelRatio assumption, and none of the arithmetic
     * `cssPointToImage` does for the test above, which samples a whole-canvas capture.
     */
    const waitForOverlap = async (
      matches: (colour: { red: number; green: number; blue: number }) => boolean,
      description: string
    ) => {
      const clip: ViewportClip = viewportClip({
        x: box.x + LAYER_OVERLAP_X - OVERLAP_SAMPLE_RADIUS,
        y: box.y + LAYER_OVERLAP_Y - OVERLAP_SAMPLE_RADIUS,
        width: OVERLAP_SAMPLE_RADIUS * 2,
        height: OVERLAP_SAMPLE_RADIUS * 2,
      });
      await waitForCanvasPixels(
        page,
        clip,
        async (screenshot) => {
          const image = await loadImageData(screenshot);
          const centre = await getColorAtPoint(image, Math.round(image.width / 2), Math.round(image.height / 2));
          return centre !== null && matches(centre);
        },
        { description }
      );
    };

    const draw = async (color: string, start: { x: number; y: number }, end: { x: number; y: number }) => {
      await clickToolButton(page, 'draw');
      // verifySwatch asserts the store picked up the colour the draw tool will stroke with.
      await setForegroundColor(page, color, true);
      await drawLine(page, box, start.x - box.x, start.y - box.y, end.x - box.x, end.y - box.y, { steps: 15 });
    };
    /** Drops `source` onto `target`, then waits on row ORDER rather than a fixed sleep. */
    const moveToTop = async (sourceName: string, targetName: string) => {
      const source = layerRow(sourceName);
      const target = layerRow(targetName);
      const previousOrder = await layerRows.allTextContents();
      const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
      const targetBox = await target.boundingBox();
      if (!targetBox) throw new Error(`Layer row ${targetName} not found`);
      await source.dispatchEvent('dragstart', { dataTransfer });
      await expect(source.locator('xpath=..')).toHaveCSS('opacity', '0.17');
      await target.dispatchEvent('dragover', { dataTransfer, clientY: targetBox.y + 5 });
      const dropIndicator = target.locator('xpath=..').locator('.bg-blue-500');
      await expect(dropIndicator).toBeVisible();
      // The first dragover renders the drop target. A second event sees that committed state
      // and calls preventDefault, as the browser's native drag event stream would.
      await dispatchDragOverAndExpectPrevented(page, target, { dataTransfer, clientY: targetBox.y + 5 });
      await target.dispatchEvent('drop', { dataTransfer, clientY: targetBox.y + 5 });
      await source.dispatchEvent('dragend', { dataTransfer });
      await expect.poll(() => layerRows.allTextContents()).not.toEqual(previousOrder);
      await expect(layerRows.first()).toContainText(sourceName);
    };
    /** Toggles a layer's visibility and waits for the row's button to name the next action. */
    const setHidden = async (name: string, hidden: boolean) => {
      await visibilityButton(name).click();
      await expect(
        visibilityButton(name),
        `the ${name} button must offer to ${hidden ? 'show' : 'hide'} the layer`
      ).toHaveAccessibleName(hidden ? 'Show layer' : 'Hide layer');
    };

    // The green and black strokes cross at the sample point; the blue stroke stays away from it
    // and gives the hidden green row a real reorder target above it. Black can only mean the
    // layer under the hidden one is still composited.
    await draw('#000000', { x: box.x + 180, y: box.y + 180 }, { x: box.x + 420, y: box.y + 340 }); // draw 2
    await draw('#00aa00', { x: box.x + 160, y: box.y + 260 }, { x: box.x + 440, y: box.y + 260 }); // draw 3
    await draw('#0000ff', { x: box.x + 80, y: box.y + 100 }, { x: box.x + 200, y: box.y + 100 }); // draw 4, top

    const isBlack = (colour: { red: number; green: number; blue: number }) =>
      colour.red < 70 && colour.green < 70 && colour.blue < 70;
    const isGreen = (colour: { red: number; green: number; blue: number }) =>
      colour.green > colour.red * 1.5 && colour.green > colour.blue * 1.5;

    // The green layer owns the overlap point before anything is hidden - the premise the rest
    // of the test measures against, and the reading that makes a later green a change.
    await waitForOverlap(isGreen, 'the green stroke to own the overlap point before the hide');

    await setHidden('draw 3', true);
    await waitForOverlap(isBlack, 'hiding the green layer to leave the black one composited at the overlap point');

    // The hidden green layer starts below the blue top row. Dropping it above that row is an
    // actual order change, and the helper verifies the row order changed before pixels are read.
    await moveToTop('draw 3', 'draw 4');

    // Both halves again, and both are needed: the NAME proves the row moved, and the composite
    // proves the move did not resurrect the layer.
    await expect(
      visibilityButton('draw 3'),
      'a reorder must not reset the visibility flag on the layer it moved'
    ).toHaveAccessibleName('Show layer');
    await waitForOverlap(
      isBlack,
      'the reordered layer to be painted at the overlap point again, which is what an un-hide looks like'
    );

    // Direction two, on the layer that was hidden: show it, then hide it again now that the
    // rows and the layers have been through a reorder.
    await setHidden('draw 3', false);
    await waitForOverlap(isGreen, 'showing the layer to bring its stroke back to the overlap point');

    await setHidden('draw 3', true);
    await waitForOverlap(isBlack, 'hiding a layer after a reorder to write the flag to the wrong row');
  });

  /**
   * The existing "layers change order and are deleted sequentially" test asserts on pixels
   * after each removal but never checks that the removal landed a row on the timeline. A
   * deletion that published no entry leaves the canvas correct and every pixel assertion green,
   * while the layer is silently un-undoable — which is the regression this pins.
   *
   * `removeLayer` in the test above confirms `requestLayerRemoval`'s request, dispatched as
   * `REMOVE_ACTION` (`src/util/constants.ts`), so the row title is the product's own spelling read
   * through the same case-insensitive filter `REORDER_ENTRY` uses for reorders.
   */
  test('deleting a layer is a history entry of its own', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#ff0000', true);
    await drawLine(page, box, 180, 180, 420, 340, { steps: 15 });

    const layerRows = page.getByTitle('Drag to reorder');
    const drawnRow = layerRows.filter({ hasText: 'draw 2' });

    const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
    await expect(historyRows, 'the document entry plus the stroke').toHaveCount(2);
    const beforeDelete = await historyRows.count();

    await drawnRow.click();
    await page.getByTestId('layers-delete-active-button').click();
    await page.getByTestId('confirm-dialog-confirm-button').click();
    await expect(drawnRow).toHaveCount(0);

    await expect(historyRows, 'deleting a layer is ONE entry of its own, not zero').toHaveCount(beforeDelete + 1);
    await expect(
      historyRows.filter({ hasText: REMOVE_ENTRY }),
      'the entry is titled "remove layer" (REMOVE_ACTION)'
    ).toHaveCount(1);
  });

  /**
   * The panel has TWO drop targets: a row (insert above / below it) and the bottom drop zone
   * (move to the very bottom). `moveToTop` in the first test exercises the row path only, so
   * the bottom zone is a separate drop that must land its own reorder entry and its own order.
   *
   * The bottom zone is the `div.flex-1.min-h-[20px]` that follows `layers-list` in
   * `LayersTab.tsx`. It is addressed by its `min-h-[20px]` class token, which no other
   * element in the panel carries, rather than by position — position is fragile when the
   * `isOverBottom` indicator appears mid-drag and shifts the sibling chain.
   */
  // PEWORK-1861: a row could only be clicked. Enter and Space now go back to it; its eye button still only toggles.
  test('a history row is reached and activated from the keyboard', async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
    const newLayer = page.getByTestId('layers-new-layer-button');
    const before = await historyRows.count();
    await newLayer.click();
    await newLayer.click();
    await expect(historyRows).toHaveCount(before + 2);
    const row = (index: number) => historyRows.nth(before - 1 + index);
    const expectCurrent = (index: number) => expect(row(index)).toHaveAttribute('aria-current', 'step');

    await row(1).focus();
    await page.keyboard.press('Enter');
    await expectCurrent(1);
    await expect(row(1)).toBeFocused();

    await row(2).focus();
    await page.keyboard.press('Space');
    await expectCurrent(2);

    // Tab goes on from a row to its eye, which toggles without moving the current state. The last step is the one
    // toggled: nothing later depends on it.
    await row(1).focus();
    await page.keyboard.press('Enter');
    await expectCurrent(1);
    await row(2).focus();
    await page.keyboard.press('Tab');
    await expect(row(2).getByRole('button')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(row(2).getByRole('button', { name: 'Enable history item' })).toBeVisible();
    await expectCurrent(1);
    await expect(historyRows).toHaveCount(before + 2);
  });

  // Crop listens for Enter ahead of everything; a focused row's Enter is still the row's.
  test('Enter on a history row goes back to it while a crop is pending', async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
    const before = await historyRows.count();
    await page.getByTestId('layers-new-layer-button').click();
    await expect(historyRows).toHaveCount(before + 1);

    await clickToolButton(page, 'crop');
    const box = (await getWorkspaceCanvas(page).boundingBox())!;
    await drawLine(page, box, 120, 120, 320, 260, { steps: 8 });

    const earlier = historyRows.nth(before - 1);
    await earlier.focus();
    await page.keyboard.press('Enter');
    await expect(earlier).toHaveAttribute('aria-current', 'step');
    await expect(historyRows, 'no crop was applied').toHaveCount(before + 1);
  });

  test('dropping a layer on the bottom drop zone sends it to the bottom', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const draw = async (color: string, start: { x: number; y: number }, end: { x: number; y: number }) => {
      await clickToolButton(page, 'draw');
      await setForegroundColor(page, color, true);
      await drawLine(page, box, start.x - box.x, start.y - box.y, end.x - box.x, end.y - box.y, { steps: 15 });
    };

    // draw 2 (bottom of stack), draw 3, draw 4 (top). Panel lists topmost first.
    await draw('#000000', { x: box.x + 180, y: box.y + 180 }, { x: box.x + 420, y: box.y + 340 });
    await draw('#ff0000', { x: box.x + 420, y: box.y + 180 }, { x: box.x + 180, y: box.y + 340 });
    await draw('#00aa00', { x: box.x + 160, y: box.y + 260 }, { x: box.x + 440, y: box.y + 260 });

    const layerRows = page.getByTitle('Drag to reorder');
    expect(await layerRows.allTextContents(), 'expected bedrock plus three strokes').toHaveLength(4);

    // Drag the top layer (draw 4) to the bottom drop zone.
    const source = layerRows.first();
    await expect(source).toContainText('draw 4');

    const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
    // The bottom drop zone's `min-h-[20px]` class is unique in the panel.
    const bottomZone = page.locator('[class*="min-h-\\[20px\\]"]');
    await expect(bottomZone).toBeVisible();

    await source.dispatchEvent('dragstart', { dataTransfer });
    await expect(source.locator('xpath=..')).toHaveCSS('opacity', '0.17');
    await dispatchDragOverAndExpectPrevented(page, bottomZone, { dataTransfer });
    await expect(bottomZone.locator('xpath=preceding-sibling::div[contains(@class, "bg-blue-500")]')).toBeVisible();
    await bottomZone.dispatchEvent('drop', { dataTransfer });
    await source.dispatchEvent('dragend', { dataTransfer });

    // The animateMove call in LayersTab uses two 200ms timers, so the row list settles after
    // the animation before the assertion races the DOM.
    await expect(layerRows.last(), 'draw 4 moved to the bottom of the stack').toContainText('draw 4');

    // One drag is one history entry, same rule as the reorder test above.
    await expect(page.getByTitle(HISTORY_ROW_TITLE).filter({ hasText: REORDER_ENTRY })).toHaveCount(1);
  });

  /**
   * Every row, without exception, renders the drag handle so the user can always start a
   * reorder. A row that rendered its name but no handle would be draggable only by accident
   * — through the row itself, which also fires `selectLayer` — and the handle is the only
   * affordance a user can reach reliably.
   *
   * The handle is `DragHandleIcon`, an `aria-hidden` SVG (`DragHandleIcon.tsx:11`), so it is
   * counted by tag rather than by role.
   */
  test('every layer row shows a drag handle', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#ff0000', true);
    await drawLine(page, box, 180, 180, 420, 340, { steps: 15 });

    const rows = page.getByTitle('Drag to reorder');
    const rowCount = await rows.count();
    expect(rowCount, 'a stroke plus the bedrock layer').toBe(2);

    const draggableStates = await rows.evaluateAll((nodes) => nodes.map((row) => row.getAttribute('draggable')));
    expect(draggableStates, 'the row itself is the drag handle except for the backing layer').toEqual([
      'true',
      'false',
    ]);
  });

  /**
   * Layer opacity preservation across reorder.
   * A layer's opacity should remain unchanged when reordered. A reorder implementation
   * that rebuilds layer objects from a snapshot without preserving the opacity field
   * would reset it to 100%, which this test catches by checking the composite pixel
   * value at the overlap point.
   */
  test('a layer keeps its opacity across a reorder', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const layerRows = page.getByTitle('Drag to reorder');
    const layerRow = (name: string) => layerRows.filter({ hasText: name });

    const draw = async (color: string, start: { x: number; y: number }, end: { x: number; y: number }) => {
      await clickToolButton(page, 'draw');
      await setForegroundColor(page, color, true);
      await drawLine(page, box, start.x - box.x, start.y - box.y, end.x - box.x, end.y - box.y, { steps: 15 });
    };
    const moveToTop = async (sourceName: string, targetName: string) => {
      const source = layerRow(sourceName);
      const target = layerRow(targetName);
      const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
      const targetBox = await target.boundingBox();
      if (!targetBox) throw new Error(`Layer row ${targetName} not found`);
      await source.dispatchEvent('dragstart', { dataTransfer });
      await expect(source.locator('xpath=..')).toHaveCSS('opacity', '0.17');
      await target.dispatchEvent('dragover', { dataTransfer, clientY: targetBox.y + 5 });
      const dropIndicator = target.locator('xpath=..').locator('.bg-blue-500');
      await expect(dropIndicator).toBeVisible();
      // The first dragover renders the drop target. A second event sees that committed state
      // and calls preventDefault, as the browser's native drag event stream would.
      await dispatchDragOverAndExpectPrevented(page, target, { dataTransfer, clientY: targetBox.y + 5 });
      await target.dispatchEvent('drop', { dataTransfer, clientY: targetBox.y + 5 });
      await source.dispatchEvent('dragend', { dataTransfer });
      await expect(layerRows.first()).toContainText(sourceName);
    };

    const waitForOverlap = async (
      matches: (colour: { red: number; green: number; blue: number }) => boolean,
      description: string
    ): Promise<{ red: number; green: number; blue: number }> => {
      const matchedColour: { value: { red: number; green: number; blue: number } | null } = { value: null };
      const clip = viewportClip({
        x: box.x + LAYER_OVERLAP_X - OVERLAP_SAMPLE_RADIUS,
        y: box.y + LAYER_OVERLAP_Y - OVERLAP_SAMPLE_RADIUS,
        width: OVERLAP_SAMPLE_RADIUS * 2,
        height: OVERLAP_SAMPLE_RADIUS * 2,
      });
      await waitForCanvasPixels(
        page,
        clip,
        async (screenshot) => {
          const image = await loadImageData(screenshot);
          const centre = await getColorAtPoint(image, Math.round(image.width / 2), Math.round(image.height / 2));
          if (centre !== null && matches(centre)) {
            matchedColour.value = centre;
            return true;
          }
          return false;
        },
        { description }
      );
      if (matchedColour.value === null) {
        throw new Error(`Canvas pixel poll completed without a matching colour for ${description}`);
      }
      return matchedColour.value;
    };

    // Two layers crossing at the overlap point
    await draw('#000000', { x: box.x + 180, y: box.y + 180 }, { x: box.x + 420, y: box.y + 340 }); // draw 2
    await draw('#00aa00', { x: box.x + 160, y: box.y + 260 }, { x: box.x + 440, y: box.y + 260 }); // draw 3, top

    // Set opacity of top layer (draw 3) to 50%
    await page.getByTestId('layer-opacity-summary').click();
    const opacitySlider = page.getByRole('slider', { name: 'Layer opacity' });
    await expect(opacitySlider).toBeVisible();
    await opacitySlider.fill('50');
    await opacitySlider.press('Tab');
    await expect(opacitySlider).toHaveValue('50');

    // Accept antialiased output from either encoded-space or linear-light 50% blending.
    const isMixed = (colour: { red: number; green: number; blue: number }) =>
      colour.green > 70 && colour.green < 150 && colour.red < 100 && colour.blue < 100;

    // Wait for opacity to take effect - green at 50% over black should be a dark green
    const initialMixed = await waitForOverlap(isMixed, 'opacity 50% green over black');

    // Put the opaque black layer above green, then move green back on top.
    await moveToTop('draw 2', 'draw 3');

    // The black layer is now on top, so the overlap should be black.
    const isBlack = (colour: { red: number; green: number; blue: number }) =>
      colour.red < 70 && colour.green < 70 && colour.blue < 70;
    await waitForOverlap(isBlack, 'black layer reordered above the semi-transparent green layer');

    await moveToTop('draw 3', 'draw 2');
    await expect(opacitySlider).toHaveValue('50');
    const restoredMixed = await waitForOverlap(isMixed, 'opacity preserved when the green layer returns to the top');
    expect(restoredMixed).toEqual(initialMixed);
  });

  /**
   * Layer blend mode preservation across reorder.
   * A layer's blend mode should remain unchanged when reordered. A reorder implementation
   * that rebuilds layer objects without preserving blendMode would reset it to 'normal',
   * which this test catches by checking the composite at the overlap point.
   */
  test('a layer keeps its blend mode across a reorder', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const layerRows = page.getByTitle('Drag to reorder');
    const layerNames = layerRows.getByTestId('layer-name');
    const layerRow = (name: string) => layerRows.filter({ hasText: name });

    const draw = async (color: string, start: { x: number; y: number }, end: { x: number; y: number }) => {
      await clickToolButton(page, 'draw');
      await setForegroundColor(page, color, true);
      await drawLine(page, box, start.x - box.x, start.y - box.y, end.x - box.x, end.y - box.y, { steps: 15 });
    };
    const moveToTop = async (sourceName: string, targetName: string) => {
      const previousOrder = await layerNames.allTextContents();
      const sourceIndex = previousOrder.indexOf(sourceName);
      expect(previousOrder[0], `Expected ${targetName} to start at the top`).toBe(targetName);
      expect(sourceIndex, `Expected ${sourceName} to be below ${targetName}`).toBeGreaterThan(0);
      const expectedOrder = [sourceName, ...previousOrder.filter((name) => name !== sourceName)];
      const source = layerRow(sourceName);
      const target = layerRow(targetName);
      const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
      const targetBox = await target.boundingBox();
      if (!targetBox) throw new Error(`Layer row ${targetName} not found`);
      await source.dispatchEvent('dragstart', { dataTransfer });
      await expect(source.locator('xpath=..')).toHaveCSS('opacity', '0.17');
      await target.dispatchEvent('dragover', { dataTransfer, clientY: targetBox.y + 5 });
      const dropIndicator = target.locator('xpath=..').locator('.bg-blue-500');
      await expect(dropIndicator).toBeVisible();
      // The first dragover renders the drop target. A second event sees that committed state
      // and calls preventDefault, as the browser's native drag event stream would.
      await dispatchDragOverAndExpectPrevented(page, target, { dataTransfer, clientY: targetBox.y + 5 });
      await target.dispatchEvent('drop', { dataTransfer, clientY: targetBox.y + 5 });
      await source.dispatchEvent('dragend', { dataTransfer });
      await expect.poll(() => layerNames.allTextContents()).toEqual(expectedOrder);
    };

    const waitForOverlap = async (
      matches: (colour: { red: number; green: number; blue: number }) => boolean,
      description: string
    ) => {
      const clip = viewportClip({
        x: box.x + LAYER_OVERLAP_X - OVERLAP_SAMPLE_RADIUS,
        y: box.y + LAYER_OVERLAP_Y - OVERLAP_SAMPLE_RADIUS,
        width: OVERLAP_SAMPLE_RADIUS * 2,
        height: OVERLAP_SAMPLE_RADIUS * 2,
      });
      await waitForCanvasPixels(
        page,
        clip,
        async (screenshot) => {
          const image = await loadImageData(screenshot);
          const centre = await getColorAtPoint(image, Math.round(image.width / 2), Math.round(image.height / 2));
          return centre !== null && matches(centre);
        },
        { description }
      );
    };

    // Two layers: black (bottom), red (top)
    await draw('#000000', { x: box.x + 180, y: box.y + 180 }, { x: box.x + 420, y: box.y + 340 }); // draw 2
    await draw('#ff0000', { x: box.x + 160, y: box.y + 260 }, { x: box.x + 440, y: box.y + 260 }); // draw 3, top

    // Set blend mode of top layer (draw 3) to 'multiply'
    const blendModeSelect = page.getByRole('combobox', { name: 'Blend mode for draw 3' });
    await expect(blendModeSelect).toBeVisible();
    await blendModeSelect.selectOption('multiply');

    // With multiply: red * black = black at overlap
    const isBlack = (colour: { red: number; green: number; blue: number }) =>
      colour.red < 70 && colour.green < 70 && colour.blue < 70;
    await waitForOverlap(isBlack, 'multiply blend mode: red * black = black');

    // Reorder the black layer above the multiply layer, then put red back on top.
    await moveToTop('draw 2', 'draw 3');

    // The red layer's setting should remain attached while it is underneath.
    await expect(blendModeSelect).toHaveValue('multiply');

    // A normal red layer over black would be red; Multiply must preserve black.
    await moveToTop('draw 3', 'draw 2');
    await expect(blendModeSelect).toHaveValue('multiply');
    await waitForOverlap(isBlack, 'blend mode preserved when the red layer returns to the top');
  });

  /**
   * Undo/redo of layer reorder (history replay).
   * Each reorder should create exactly one history entry. Undo should reverse the
   * reorder and redo should re-apply it. This tests the full history replay path
   * for layer reordering operations.
   */
  test('undo reverses a layer reorder and redo re-applies it', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    const canvas = getWorkspaceCanvas(page);
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const layerRows = page.getByTitle('Drag to reorder');
    const layerRow = (name: string) => layerRows.filter({ hasText: name });

    const draw = async (color: string, start: { x: number; y: number }, end: { x: number; y: number }) => {
      await clickToolButton(page, 'draw');
      await setForegroundColor(page, color, true);
      await drawLine(page, box, start.x - box.x, start.y - box.y, end.x - box.x, end.y - box.y, { steps: 15 });
    };
    const moveToTop = async (sourceName: string, targetName: string) => {
      const source = layerRow(sourceName);
      const target = layerRow(targetName);
      const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
      const targetBox = await target.boundingBox();
      if (!targetBox) throw new Error(`Layer row ${targetName} not found`);
      await source.dispatchEvent('dragstart', { dataTransfer });
      await expect(source.locator('xpath=..')).toHaveCSS('opacity', '0.17');
      await target.dispatchEvent('dragover', { dataTransfer, clientY: targetBox.y + 5 });
      const dropIndicator = target.locator('xpath=..').locator('.bg-blue-500');
      await expect(dropIndicator).toBeVisible();
      // The first dragover renders the drop target. A second event sees that committed state
      // and calls preventDefault, as the browser's native drag event stream would.
      await dispatchDragOverAndExpectPrevented(page, target, { dataTransfer, clientY: targetBox.y + 5 });
      await target.dispatchEvent('drop', { dataTransfer, clientY: targetBox.y + 5 });
      await source.dispatchEvent('dragend', { dataTransfer });
      await expect(layerRows.first()).toContainText(sourceName);
    };

    const waitForOverlap = async (
      matches: (colour: { red: number; green: number; blue: number }) => boolean,
      description: string
    ) => {
      const clip = viewportClip({
        x: box.x + LAYER_OVERLAP_X - OVERLAP_SAMPLE_RADIUS,
        y: box.y + LAYER_OVERLAP_Y - OVERLAP_SAMPLE_RADIUS,
        width: OVERLAP_SAMPLE_RADIUS * 2,
        height: OVERLAP_SAMPLE_RADIUS * 2,
      });
      await waitForCanvasPixels(
        page,
        clip,
        async (screenshot) => {
          const image = await loadImageData(screenshot);
          const centre = await getColorAtPoint(image, Math.round(image.width / 2), Math.round(image.height / 2));
          return centre !== null && matches(centre);
        },
        { description }
      );
    };

    // Three layers: black (bottom), red (middle), green (top)
    await draw('#000000', { x: box.x + 180, y: box.y + 180 }, { x: box.x + 420, y: box.y + 340 }); // draw 2
    await draw('#ff0000', { x: box.x + 420, y: box.y + 180 }, { x: box.x + 180, y: box.y + 340 }); // draw 3
    await draw('#00aa00', { x: box.x + 160, y: box.y + 260 }, { x: box.x + 440, y: box.y + 260 }); // draw 4, top

    const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
    const historyCountBefore = await historyRows.count();

    // Move green (draw 4) to top of red (draw 3) - but green is already on top, so move black to top
    await moveToTop('draw 2', 'draw 4'); // black to top
    // Order should now be: black, green, red, Blank 1

    const historyCountAfterFirstReorder = await historyRows.count();
    expect(historyCountAfterFirstReorder, 'one reorder = one history entry').toBe(historyCountBefore + 1);

    // Verify order: black on top
    const isBlack = (colour: { red: number; green: number; blue: number }) =>
      colour.red < 70 && colour.green < 70 && colour.blue < 70;
    await waitForOverlap(isBlack, 'black on top after first reorder');

    // Undo
    const undoButton = page.getByTestId('undo-button');
    await expect(undoButton).toBeEnabled();
    await undoButton.click();

    // After undo, green should be back on top
    const isGreen = (colour: { red: number; green: number; blue: number }) =>
      colour.green > colour.red * 1.5 && colour.green > colour.blue * 1.5;
    await waitForOverlap(isGreen, 'undo restores green on top');

    // Redo
    const redoButton = page.getByTestId('redo-button');
    await expect(redoButton).toBeEnabled();
    await redoButton.click();

    // After redo, black should be on top again
    await waitForOverlap(isBlack, 'redo re-applies black on top');

    // Verify history entry count
    const historyCountAfterRedo = await historyRows.count();
    expect(historyCountAfterRedo, 'undo+redo does not create new history entries').toBe(historyCountAfterFirstReorder);
  });
});

test.describe('Tablet touch layer reordering', () => {
  test.use({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 2, hasTouch: true });

  test('long-presses the thumbnail, previews insertion, and records one visible reorder', async ({ page }) => {
    test.setTimeout(SEQUENTIAL_LAYER_TEST_TIMEOUT_MS);

    let touch: Awaited<ReturnType<ReturnType<typeof page.context>['newCDPSession']>> | null = null;
    let touchActive = false;

    try {
      await page.goto('/');
      const canvas = getWorkspaceCanvas(page);
      await expect(canvas).toBeVisible();
      await clickToolButton(page, 'draw');
      const readCanvasBox = async () => {
        const box = await canvas.boundingBox();
        if (!box) throw new Error('Canvas not found');
        return box;
      };

      const draw = async (color: string, start: { x: number; y: number }, end: { x: number; y: number }) => {
        await setForegroundColor(page, color, true);
        const box = await readCanvasBox();
        await drawLine(page, box, start.x, start.y, end.x, end.y, { steps: 15 });
      };

      // Green initially covers red. A non-overlapping blue layer separates them; dragging red to
      // green's insertion line is non-adjacent and makes red visible at their crossing.
      await draw('#ff0000', { x: 420, y: 180 }, { x: 180, y: 340 });
      await draw('#0000ff', { x: 80, y: 100 }, { x: 200, y: 100 });
      await draw('#00aa00', { x: 160, y: 260 }, { x: 440, y: 260 });

      const overlapBox = await readCanvasBox();
      const overlapClip = viewportClip({
        x: overlapBox.x + LAYER_OVERLAP_X - OVERLAP_SAMPLE_RADIUS,
        y: overlapBox.y + LAYER_OVERLAP_Y - OVERLAP_SAMPLE_RADIUS,
        width: OVERLAP_SAMPLE_RADIUS * 2,
        height: OVERLAP_SAMPLE_RADIUS * 2,
      });
      const waitForOverlap = async (
        matches: (color: { red: number; green: number; blue: number }) => boolean,
        description: string
      ) => {
        const sample: { color: { red: number; green: number; blue: number } | null } = { color: null };
        try {
          await waitForCanvasPixels(
            page,
            overlapClip,
            async (screenshot) => {
              const image = await loadImageData(screenshot);
              sample.color = await getColorAtPoint(image, Math.round(image.width / 2), Math.round(image.height / 2));
              return sample.color !== null && matches(sample.color);
            },
            { description }
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(
            `${message}; last sampled center RGB for viewport clip ${JSON.stringify(overlapClip)}: ${JSON.stringify(sample.color)}`,
            { cause: error }
          );
        }
        if (!sample.color) throw new Error(`No pixel sample at overlap: ${description}`);
        return sample.color;
      };
      const isGreen = (color: { red: number; green: number; blue: number }) =>
        color.green > color.red * 1.5 && color.green > color.blue * 1.5;
      const isRed = (color: { red: number; green: number; blue: number }) =>
        color.red > color.green * 1.5 && color.red > color.blue * 1.5 && color.red > 100;

      const initialPixel = await waitForOverlap(isGreen, 'green owns the overlap before touch reorder');
      expect(isGreen(initialPixel), 'the before-pixel must be green').toBe(true);

      const layerRows = page.getByTestId('layer-row');
      const sourceRow = layerRows.filter({ hasText: 'draw 2' });
      const targetRow = layerRows.filter({ hasText: 'draw 4' });
      const thumbnail = sourceRow.getByTestId('layer-thumbnail');
      const layersList = page.getByTestId('layers-list');
      const holdMs = Number(await layersList.getAttribute('data-touch-reorder-hold-ms'));
      if (!Number.isFinite(holdMs) || holdMs <= 0) throw new Error('Touch reorder hold duration is unavailable');
      await layersList.evaluate((element) => {
        element.style.maxHeight = '120px';
        element.scrollTop = 0;
      });
      await expect.poll(() => layersList.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
      const initialPageScroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
      const sourceBox = await thumbnail.boundingBox();
      const targetBox = await targetRow.boundingBox();
      if (!sourceBox || !targetBox) throw new Error('Touch reorder rows are not visible');
      const sourcePoint = {
        x: Math.round(sourceBox.x + sourceBox.width / 2),
        y: Math.round(sourceBox.y + sourceBox.height / 2),
      };
      const targetPoint = {
        x: Math.round(targetBox.x + targetBox.width / 2),
        y: Math.round(targetBox.y + targetBox.height / 2),
      };
      const targetId = await targetRow.getAttribute('data-layer-id');
      if (!targetId) throw new Error('Touch reorder target has no layer identity');

      const eventTypes = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'];

      // Listener installation and CDP session creation are both inside the try/finally below.
      await page.evaluate((types) => {
        const target = window as TraceWindow;
        target.__tabletLayerPointerTrace = [];
        const listener = (event: Event) => {
          if (!(event instanceof PointerEvent)) return;
          const hitLayerId = document
            .elementFromPoint(event.clientX, event.clientY)
            ?.closest<HTMLElement>('[data-testid="layer-row"]')?.dataset.layerId;
          target.__tabletLayerPointerTrace?.push({
            type: event.type,
            pointerId: event.pointerId,
            pointerType: event.pointerType,
            isPrimary: event.isPrimary,
            time: performance.now(),
            hitLayerId: hitLayerId ?? null,
          });
        };
        target.__clearTabletLayerPointerTrace = () => {
          for (const type of types) document.removeEventListener(type, listener, true);
          delete target.__tabletLayerPointerTrace;
          delete target.__clearTabletLayerPointerTrace;
        };
        for (const type of types) document.addEventListener(type, listener, true);
      }, eventTypes);

      touch = await page.context().newCDPSession(page);
      const readPointerTrace = () => page.evaluate(() => (window as TraceWindow).__tabletLayerPointerTrace ?? []);
      const sendTouch = async (type: 'touchStart' | 'touchMove' | 'touchEnd', point?: { x: number; y: number }) => {
        if (type === 'touchStart') touchActive = true;
        await touch!.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: point ? [{ id: 1, x: point.x, y: point.y, radiusX: 1, radiusY: 1, force: 1 }] : [],
        });
        if (type === 'touchEnd') touchActive = false;
      };
      const dispatchEarlyStartAndMove = async () => {
        touchActive = true;
        const start = touch!.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ id: 1, x: sourcePoint.x, y: sourcePoint.y, radiusX: 1, radiusY: 1, force: 1 }],
        });
        const move = touch!.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ id: 1, x: targetPoint.x, y: targetPoint.y, radiusX: 1, radiusY: 1, force: 1 }],
        });
        await Promise.all([start, move]);
      };

      const initialOrder = await layerRows.allTextContents();
      const historyRows = page.getByTitle(HISTORY_ROW_TITLE);
      const reorderRows = historyRows.filter({ hasText: REORDER_ENTRY });
      const reorderCountBefore = await reorderRows.count();

      // Moving before the hold expires cancels the candidate gesture; it must not reorder or scroll.
      // Send both CDP requests without waiting for the first acknowledgement, so a slow runner
      // does not spend most of the hold window in the test harness between pointerdown and move.
      await dispatchEarlyStartAndMove();
      const earlyTrace = await readPointerTrace();
      const earlyDown = earlyTrace.find((event) => event.type === 'pointerdown');
      const earlyMove = earlyTrace.find((event) => event.type === 'pointermove');
      expect(earlyDown?.pointerType).toBe('touch');
      expect(earlyDown?.isPrimary).toBe(true);
      expect(earlyMove?.hitLayerId).toBe(targetId);
      expect(earlyMove!.time - earlyDown!.time).toBeLessThan(holdMs);
      const earlyPointerId = earlyDown!.pointerId;
      await sendTouch('touchEnd');
      await expect
        .poll(async () => {
          const trace = await readPointerTrace();
          return trace.some((event) => event.type === 'pointerup' && event.pointerId === earlyPointerId);
        })
        .toBe(true);
      const earlyCompletedTrace = await readPointerTrace();
      expect(
        earlyCompletedTrace.some((event) => event.type === 'pointercancel' && event.pointerId === earlyPointerId)
      ).toBe(false);
      await expect
        .poll(async () =>
          (await readPointerTrace()).some(
            (event) => event.type === 'lostpointercapture' && event.pointerId === earlyPointerId
          )
        )
        .toBe(true);
      await page.waitForTimeout(holdMs + 25);
      expect(await layerRows.allTextContents()).toEqual(initialOrder);
      expect(await reorderRows.count()).toBe(reorderCountBefore);
      expect(await layersList.evaluate((element) => element.scrollTop)).toBe(0);
      expect(await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))).toEqual(initialPageScroll);
      expect(earlyTrace.some((event) => event.type === 'pointercancel')).toBe(false);
      const historyCountBefore = await historyRows.count();
      const successfulReorderCountBefore = await reorderRows.count();

      // Hold on the thumbnail, then cross the existing movement threshold and inspect the target marker.
      await page.evaluate(() => {
        (window as TraceWindow).__tabletLayerPointerTrace = [];
      });
      await sendTouch('touchStart', sourcePoint);
      await page.waitForTimeout(holdMs + 25);
      await expect(targetRow.locator('div.bg-blue-500')).toHaveCount(0);
      await sendTouch('touchMove', targetPoint);
      await expect(targetRow.locator('div.bg-blue-500')).toBeVisible();

      const activeTrace = await readPointerTrace();
      const activeDown = activeTrace.find((event) => event.type === 'pointerdown');
      const targetMove = activeTrace.find((event) => event.type === 'pointermove' && event.hitLayerId === targetId);
      expect(activeDown?.pointerType).toBe('touch');
      expect(activeDown?.isPrimary).toBe(true);
      expect(targetMove).toBeDefined();
      expect(targetMove!.time - activeDown!.time).toBeGreaterThanOrEqual(holdMs);
      expect(activeTrace.some((event) => event.type === 'pointercancel')).toBe(false);

      const activePointerId = activeDown!.pointerId;
      await sendTouch('touchEnd');
      await expect
        .poll(async () =>
          (await readPointerTrace()).some((event) => event.type === 'pointerup' && event.pointerId === activePointerId)
        )
        .toBe(true);
      const completedActiveTrace = await readPointerTrace();
      expect(
        completedActiveTrace.some((event) => event.type === 'pointercancel' && event.pointerId === activePointerId)
      ).toBe(false);
      await expect
        .poll(async () =>
          (await readPointerTrace()).some(
            (event) => event.type === 'lostpointercapture' && event.pointerId === activePointerId
          )
        )
        .toBe(true);
      await expect
        .poll(async () => {
          const order = await layerRows.allTextContents();
          return (
            order.findIndex((text) => text.includes('draw 2')) < order.findIndex((text) => text.includes('draw 4'))
          );
        })
        .toBe(true);
      await expect(reorderRows).toHaveCount(successfulReorderCountBefore + 1);
      await expect(historyRows).toHaveCount(historyCountBefore + 1);
      expect(await layerRows.getByTestId('layer-name').allTextContents()).toEqual([
        'draw 2',
        'draw 4',
        'draw 3',
        'Blank 1',
      ]);
      expect(await layersList.evaluate((element) => element.scrollTop)).toBe(0);
      expect(await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))).toEqual(initialPageScroll);

      const finalPixel = await waitForOverlap(isRed, 'red owns the overlap after touch reorder');
      expect(isRed(finalPixel), 'the after-pixel must be red').toBe(true);
    } finally {
      try {
        if (touch && touchActive) {
          try {
            await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
          } catch {
            // The page or CDP target may already have closed after a failed assertion.
          }
        }
      } finally {
        try {
          await touch?.detach();
        } finally {
          try {
            await page.evaluate(() => (window as TraceWindow).__clearTabletLayerPointerTrace?.());
          } catch {
            // A closed page has already released its document listeners.
          }
        }
      }
    }
  });
});

test.describe('Layer locking state preservation across reorder', () => {
  test('a locked layer remains locked after reorder', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);

    await page.goto('/');
    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Canvas not found');

    const layerRows = page.getByTitle('Drag to reorder');
    const layerRow = (name: string) => layerRows.filter({ hasText: name });

    const draw = async (color: string, start: { x: number; y: number }, end: { x: number; y: number }) => {
      await clickToolButton(page, 'draw');
      await setForegroundColor(page, color, true);
      await drawLine(page, box, start.x - box.x, start.y - box.y, end.x - box.x, end.y - box.y, { steps: 15 });
    };

    const moveToTop = async (sourceName: string, targetName: string) => {
      const source = layerRow(sourceName);
      const target = layerRow(targetName);
      const dataTransfer = await page.evaluateHandle(() => new DataTransfer());
      const targetBox = await target.boundingBox();
      if (!targetBox) throw new Error(`Layer row ${targetName} not found`);
      await source.dispatchEvent('dragstart', { dataTransfer });
      await expect(source.locator('xpath=..')).toHaveCSS('opacity', '0.17');
      await target.dispatchEvent('dragover', { dataTransfer, clientY: targetBox.y + 5 });
      const dropIndicator = target.locator('xpath=..').locator('.bg-blue-500');
      await expect(dropIndicator).toBeVisible();
      await dispatchDragOverAndExpectPrevented(page, target, { dataTransfer, clientY: targetBox.y + 5 });
      await target.dispatchEvent('drop', { dataTransfer, clientY: targetBox.y + 5 });
      await source.dispatchEvent('dragend', { dataTransfer });
      await expect(layerRows.first()).toContainText(sourceName);
    };

    const lockButton = (name: string) => page.getByRole('button', { name: new RegExp(`^(Lock|Unlock) ${name}$`) });

    // Two layers: black (bottom), green (top)
    await draw('#000000', { x: box.x + 180, y: box.y + 180 }, { x: box.x + 420, y: box.y + 340 }); // draw 2
    await draw('#00aa00', { x: box.x + 160, y: box.y + 260 }, { x: box.x + 440, y: box.y + 260 }); // draw 3, top

    // Lock the top layer (draw 3)
    await expect(lockButton('draw 3')).toHaveAccessibleName('Lock draw 3');
    await lockButton('draw 3').click();
    await expect(lockButton('draw 3')).toHaveAccessibleName('Unlock draw 3');

    // Reorder: move black to top
    await moveToTop('draw 2', 'draw 3');

    // Lock state should persist
    await expect(lockButton('draw 3'), 'lock state must survive reorder').toHaveAccessibleName('Unlock draw 3');
  });
});
