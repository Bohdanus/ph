import { expect, type Locator, type Page, test } from './fixtures/extended-test';
import {
  CANVAS_REDRAW_TIMEOUT_MS,
  type BoundingBox,
  documentToCanvasOffset,
  drawLine,
  documentOnlyPixelMask,
  getWorkspaceCanvas,
  hasDarkPixels,
  hasRedPixels,
} from './helpers/canvas-helpers';
import { type CanvasPixelPredicate, waitForCanvasPixels } from './helpers/canvas-redraw';
import { documentClipInBox } from './helpers/document-sampling';
import { viewportClip, type ViewportClip } from './helpers/screenshot-scale';
import { clickToolButton, navigateAndSelectInFlyout, openToolFlyout } from './helpers/toolbar-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { acceptDiscardPrompt } from './helpers/discard-prompt';
import { committedAntsOutline, waitForCommittedAnts, waitForNoCommittedAnts } from './helpers/selection-ants';

import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
const hasNoDarkPixels: CanvasPixelPredicate = async (screenshot, mask) => !(await hasDarkPixels(screenshot, mask));

/**
 * Document-space coordinates for the standard test lines.
 * Mirrors the box-relative LINE_* constants but expressed in the 800x600 document space.
 * Two lines: first at y=150, second at y=350 (150 + ROW_OFFSET).
 */
const DOC_LINE_START_X = 150;
const DOC_LINE_END_X = 350;
const DOC_LINE_Y_1 = 150;
const DOC_LINE_Y_2 = 350;

/**
 * Computes a viewport clip around a document-space line.
 * 20px padding around the line in box space, matching the pattern in `color.spec.ts`
 * and `adjustments.spec.ts`.
 */
function computeLineClip(box: BoundingBox, docY: number): ViewportClip {
  const start = documentToCanvasOffset(box, DOC_LINE_START_X, docY);
  const end = documentToCanvasOffset(box, DOC_LINE_END_X, docY);
  return viewportClip({
    x: box.x + Math.min(start.x, end.x) - 20,
    y: box.y + Math.min(start.y, end.y) - 20,
    width: Math.abs(end.x - start.x) + 40,
    height: 40,
  } as const);
}

async function canvasBox(page: Page): Promise<BoundingBox> {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('The workspace canvas has no box, so strokes cannot be placed');
  return box;
}

/** `HistoryTab` mints one `<li>` per entry, newest first, each titled with the rewind action. */
const historyRows = (page: Page): Locator => page.getByTitle('Click to go back to this state');

/**
 * The rows for `draw` commits only. `getHistoryItemTitle` names a tool entry after its
 * tool, so a stroke made with the draw tool is the one row that reads exactly "draw", and
 * filtering on that excludes the document's own opening entry whatever it is called.
 */
const drawRows = (page: Page): Locator => historyRows(page).filter({ hasText: /^draw/ });

const disableButton = (row: Locator): Locator => row.getByTitle('Disable history item');
const enableButton = (row: Locator): Locator => row.getByTitle('Enable history item');

/** Rows for selection entries. Currently all labeled "selection" (lowercase, CSS capitalize only affects visual) per HANDOFF item 32. */
// Selection history rows are titled 'change selection' when a selection is made and 'deselect' when it is cleared
// (selectionHistoryTitle), so the clear row does not contain the word "selection".
const selectionRows = (page: Page): Locator => historyRows(page).filter({ hasText: /selection|deselect/ });

test.describe('History panel', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test('the panel lists one row per committed edit, newest first', async ({ page }) => {
    const box = await canvasBox(page);

    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#000000', true);
    const start1 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_Y_1);
    const end1 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_Y_1);
    await drawLine(page, box, start1.x, start1.y, end1.x, end1.y);
    await waitForCanvasPixels(page, documentClipInBox(box), hasDarkPixels, { description: 'the first stroke' });
    await expect(drawRows(page), 'one row after one stroke').toHaveCount(1);

    const start2 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_Y_2);
    const end2 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_Y_2);
    await drawLine(page, box, start2.x, start2.y, end2.x, end2.y);
    await expect(drawRows(page), 'one row per stroke, not per panel').toHaveCount(2);

    // Newest first, and only the tip is marked as the current state.
    await expect(drawRows(page).first()).toContainText('draw');
    await expect(drawRows(page).first().getByTitle('Current state')).toBeVisible();
    await expect(drawRows(page).last().getByTitle('Current state')).toHaveCount(0);
  });

  test('clicking an earlier row rewinds the canvas without touching the undo button', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    const box = await canvasBox(page);
    const start1 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_Y_1);
    const end1 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_Y_1);
    const start2 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_Y_2);
    const end2 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_Y_2);
    const firstClip = computeLineClip(box, DOC_LINE_Y_1);
    const secondClip = computeLineClip(box, DOC_LINE_Y_2);

    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#000000', true);
    await drawLine(page, box, start1.x, start1.y, end1.x, end1.y);
    await waitForCanvasPixels(page, firstClip, hasDarkPixels, { description: 'the first stroke' });
    await drawLine(page, box, start2.x, start2.y, end2.x, end2.y);
    await waitForCanvasPixels(page, secondClip, hasDarkPixels, { description: 'the second stroke' });

    await drawRows(page).last().click();
    await waitForCanvasPixels(page, secondClip, hasNoDarkPixels, { description: 'the rewound second stroke' });
    await expect
      .poll(
        async () =>
          hasDarkPixels(await page.screenshot({ clip: firstClip }), await documentOnlyPixelMask(page, firstClip)),
        {
          message: 'the first stroke is the state being rewound to, so it must survive',
        }
      )
      .toBe(true);

    // The panel is a second front end onto the same timeline, so the toolbar buttons have
    // to agree with it: a rewind past the tip is what makes redo available.
    await expect(page.getByTestId('redo-button')).toBeEnabled();
    await expect(drawRows(page).last().getByTitle('Current state'), 'the marker follows the click').toBeVisible();

    await drawRows(page).first().click();
    await waitForCanvasPixels(page, secondClip, hasDarkPixels, { description: 'the replayed second stroke' });
    await expect(page.getByTestId('redo-button')).toBeDisabled();
  });

  test('the eye disables an entry, and the current state is recomputed without it', async ({ page }) => {
    test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    const box = await canvasBox(page);
    const firstClip = computeLineClip(box, DOC_LINE_Y_1);
    const secondClip = computeLineClip(box, DOC_LINE_Y_2);
    const start1 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_Y_1);
    const end1 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_Y_1);
    const start2 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_Y_2);
    const end2 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_Y_2);

    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#000000', true);
    await drawLine(page, box, start1.x, start1.y, end1.x, end1.y);
    await waitForCanvasPixels(page, firstClip, hasDarkPixels, { description: 'the first stroke' });
    await drawLine(page, box, start2.x, start2.y, end2.x, end2.y);
    await waitForCanvasPixels(page, secondClip, hasDarkPixels, { description: 'the second stroke' });

    // `toggleDisabled` replays to the SAME cursor with the entry flagged out, so the
    // document under the cursor changes without the cursor moving. That is the whole
    // point of the control and nothing else in the app behaves this way.
    const oldest = drawRows(page).last();
    await disableButton(oldest).click();
    await expect(enableButton(oldest), 'the eye now offers to put it back').toBeVisible();
    await waitForCanvasPixels(page, firstClip, hasNoDarkPixels, { description: 'the disabled entry' });
    await expect
      .poll(
        async () =>
          hasDarkPixels(await page.screenshot({ clip: secondClip }), await documentOnlyPixelMask(page, secondClip)),
        {
          message: 'only the disabled entry is recomputed away, never its neighbours',
        }
      )
      .toBe(true);
    await expect(drawRows(page).first().getByTitle('Current state'), 'the cursor has not moved').toBeVisible();

    await enableButton(oldest).click();
    await expect(disableButton(oldest)).toBeVisible();
    await waitForCanvasPixels(page, firstClip, hasDarkPixels, { description: 'the re-enabled entry' });
  });

  test('a new document starts a fresh timeline, not the previous one', async ({ page }) => {
    const box = await canvasBox(page);
    const clip = computeLineClip(box, DOC_LINE_Y_1);

    // The panel only renders once the store has a document, and a document's own opening
    // entry is already on its timeline — so a fresh document has exactly one opening row,
    // and `HistoryTab`'s "No history yet." branch is unreachable for a real document. Check
    // visibility too: a count alone would pass if the row were hidden in a rolled-up panel.
    await expect(historyRows(page)).toHaveCount(1);
    await expect(historyRows(page).first()).toBeVisible();

    await clickToolButton(page, 'draw');
    await setForegroundColor(page, '#000000', true);
    const start1 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_Y_1);
    const end1 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_Y_1);
    await drawLine(page, box, start1.x, start1.y, end1.x, end1.y);
    await waitForCanvasPixels(page, clip, hasDarkPixels, { description: "the first document's stroke" });
    await expect(drawRows(page), 'the first document has an entry for the second to lose').toHaveCount(1);
    await expect(page.getByTestId('undo-button')).toBeEnabled();

    await page.getByTestId('header-file-menu-button').click();
    await page.getByTestId('header-file-new-button').click();
    // The stroke above is work, so File > New is gated behind the app's own discard
    // prompt. It has to be ACCEPTED, not merely tolerated: the New Image dialog is only
    // reached once the guard resolves, and the fresh timeline this test is about exists
    // only if that dialog is submitted. The `page.on('dialog')` that used to stand here
    // was a no-op for two reasons at once — it only ever matched the native `confirm()`
    // this replaced, and Playwright auto-dismisses a dialog nobody is listening for, so a
    // menu item that had stopped asking could not be told apart from a declined guard.
    await acceptDiscardPrompt(page);
    await page.getByTestId('new-image-dialog-submit-button').click();

    await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
    await expect(drawRows(page), "the new document must not inherit the first one's entries").toHaveCount(0);
    await expect(historyRows(page)).toHaveCount(1);
    await expect(historyRows(page).first()).toBeVisible();
    await expect(page.getByTestId('undo-button'), 'a new document starts with nothing to undo').toBeDisabled();
    await expect(page.getByTestId('redo-button')).toBeDisabled();
    await waitForCanvasPixels(page, clip, hasNoDarkPixels, { description: "the first document's stroke" });
  });

  test.describe('HANDOFF item 32: selection rows in History panel', () => {
    test.beforeEach(() => {
      test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    });

    test('rectangular selection creates a SELECTION_ACTION row', async ({ page }) => {
      const box = await canvasBox(page);
      await openToolFlyout(page, 'rectangular-selection');
      await navigateAndSelectInFlyout(page, 'rectangular-selection', 'Rectangular Marquee Tool');
      // Drag a rectangle selection
      await page.mouse.move(box.x + 100, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + 200, box.y + 200);
      await page.mouse.up();
      // Wait for selection to be committed
      await waitForCommittedAnts(page, 'the selection to be created');
      // Verify selection row appears
      await expect(selectionRows(page)).toHaveCount(1);
      await expect(selectionRows(page).first()).toContainText('selection');
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();
    });

    test('magic wand selection creates a SELECTION_ACTION row', async ({ page }) => {
      const box = await canvasBox(page);
      const clip = documentClipInBox(box);
      // First draw something to select
      await clickToolButton(page, 'draw');
      await setForegroundColor(page, '#cc0000', true);
      const start1 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_Y_1);
      const end1 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_Y_1);
      await drawLine(page, box, start1.x, start1.y, end1.x, end1.y);
      await waitForCanvasPixels(page, clip, hasRedPixels, { description: 'the stroke to select' });

      await openToolFlyout(page, 'magic-wand');
      await navigateAndSelectInFlyout(page, 'magic-wand', 'Magic Wand Tool');
      const centre = documentToCanvasOffset(box, (DOC_LINE_START_X + DOC_LINE_END_X) / 2, DOC_LINE_Y_1);
      await page.mouse.click(box.x + centre.x, box.y + centre.y);
      // Wait for selection to be committed
      await waitForCommittedAnts(page, 'the magic wand selection to be created');
      // Verify selection row appears
      await expect(selectionRows(page)).toHaveCount(1);
      await expect(selectionRows(page).first()).toContainText('selection');
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();
    });

    test('switching to an unsupported pixel tool clears the selection in history', async ({ page }) => {
      const box = await canvasBox(page);
      // Create a selection
      await openToolFlyout(page, 'rectangular-selection');
      await navigateAndSelectInFlyout(page, 'rectangular-selection', 'Rectangular Marquee Tool');
      await page.mouse.move(box.x + 100, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + 200, box.y + 200);
      await page.mouse.up();
      await waitForCommittedAnts(page, 'the selection to be created');
      await expect(selectionRows(page)).toHaveCount(1);
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();

      // Draw does not yet apply selection coverage, so the switch clears it before editing.
      await clickToolButton(page, 'draw');
      // Wait for the undoable selection clear to be committed.
      await waitForNoCommittedAnts(page, 'the selection to be cleared');
      // Verify new selection row appears (the deselect)
      await expect(selectionRows(page)).toHaveCount(2);
      await expect(selectionRows(page).first()).toContainText('deselect');
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();
    });

    test('clear/deselect control creates a SELECTION_ACTION row', async ({ page }) => {
      const box = await canvasBox(page);
      await openToolFlyout(page, 'rectangular-selection');
      await navigateAndSelectInFlyout(page, 'rectangular-selection', 'Rectangular Marquee Tool');
      await page.mouse.move(box.x + 100, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + 200, box.y + 200);
      await page.mouse.up();
      await waitForCommittedAnts(page, 'the selection to be created');
      await expect(selectionRows(page)).toHaveCount(1);
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();

      // Click the Deselect button in the options bar
      await page.getByRole('button', { name: 'Deselect' }).click();
      await waitForNoCommittedAnts(page, 'the selection to be cleared');
      // Verify new selection row appears (the clear)
      await expect(selectionRows(page)).toHaveCount(2);
      await expect(selectionRows(page).first()).toContainText('deselect');
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();
    });
  });

  test.describe('HANDOFF item 31: selection baseline restore on undo/redo', () => {
    test.beforeEach(() => {
      test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
    });

    test('selection restore on undo after selection clear', async ({ page }) => {
      const box = await canvasBox(page);
      // Create a rectangular selection
      await openToolFlyout(page, 'rectangular-selection');
      await navigateAndSelectInFlyout(page, 'rectangular-selection', 'Rectangular Marquee Tool');
      await page.mouse.move(box.x + 100, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + 200, box.y + 200);
      await page.mouse.up();
      await waitForCommittedAnts(page, 'the selection to be created');
      await expect(selectionRows(page)).toHaveCount(1);
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();
      const selectionOutline = await committedAntsOutline(page);
      expect(selectionOutline).not.toBeNull();

      // Click the Deselect button in the options bar (creates SELECTION_ACTION clear entry)
      await page.getByRole('button', { name: 'Deselect' }).click();
      await waitForNoCommittedAnts(page, 'the selection to be cleared');
      await expect(selectionRows(page)).toHaveCount(2);
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();

      // Undo should restore the selection
      await expect(page.getByTestId('undo-button')).toBeEnabled();
      await page.getByTestId('undo-button').click();
      await expect
        .poll(() => committedAntsOutline(page), {
          message: 'undo restores the exact selection outline',
          timeout: CANVAS_REDRAW_TIMEOUT_MS,
        })
        .toEqual(selectionOutline);
      await expect(selectionRows(page)).toHaveCount(2);
      await expect(selectionRows(page).last().getByTitle('Current state')).toBeVisible();
    });

    test('selection move creates separate SELECTION_ACTION row and restores on undo', async ({ page }) => {
      const box = await canvasBox(page);
      // Create a rectangular selection
      await openToolFlyout(page, 'rectangular-selection');
      await navigateAndSelectInFlyout(page, 'rectangular-selection', 'Rectangular Marquee Tool');
      await page.mouse.move(box.x + 100, box.y + 100);
      await page.mouse.down();
      await page.mouse.move(box.x + 200, box.y + 200);
      await page.mouse.up();
      await waitForCommittedAnts(page, 'the selection to be created');
      const initialOutline = await committedAntsOutline(page);
      expect(initialOutline).not.toBeNull();

      // Move the selection (drag from inside)
      await page.mouse.move(box.x + 150, box.y + 150);
      await page.mouse.down();
      await page.mouse.move(box.x + 250, box.y + 250);
      await page.mouse.up();
      // The ants canvas redraws on animation frames; wait for the new geometry rather than
      // accepting the still-painted outline from before the move.
      await expect
        .poll(
          async () => {
            const outline = await committedAntsOutline(page);
            return outline !== null && JSON.stringify(outline) !== JSON.stringify(initialOutline);
          },
          { timeout: CANVAS_REDRAW_TIMEOUT_MS, message: 'the ants canvas to show the moved selection' }
        )
        .toBe(true);
      const movedOutline = await committedAntsOutline(page);
      expect(movedOutline).not.toBeNull();
      expect(movedOutline).not.toEqual(initialOutline);
      await expect(selectionRows(page)).toHaveCount(2);
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();

      // Undo should restore the selection to original position
      await expect(page.getByTestId('undo-button')).toBeEnabled();
      await page.getByTestId('undo-button').click();
      await expect
        .poll(() => committedAntsOutline(page), {
          timeout: CANVAS_REDRAW_TIMEOUT_MS,
          message: 'the ants canvas to redraw the original selection after undo',
        })
        .toEqual(initialOutline);
      await expect(selectionRows(page)).toHaveCount(2);
      await expect(selectionRows(page).last().getByTitle('Current state')).toBeVisible();
      const restoredOutline = await committedAntsOutline(page);
      expect(restoredOutline).not.toBeNull();
      expect(restoredOutline).toEqual(initialOutline);

      // Redo must restore the moved selection recorded by the second history row.
      await expect(page.getByTestId('redo-button')).toBeEnabled();
      await page.getByTestId('redo-button').click();
      await expect
        .poll(() => committedAntsOutline(page), {
          timeout: CANVAS_REDRAW_TIMEOUT_MS,
          message: 'the ants canvas to redraw the moved selection after redo',
        })
        .toEqual(movedOutline);
      await expect(selectionRows(page).first().getByTitle('Current state')).toBeVisible();
      const redoneOutline = await committedAntsOutline(page);
      expect(redoneOutline).not.toBeNull();
      expect(redoneOutline).toEqual(movedOutline);
    });
  });
});
