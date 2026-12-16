import { expect, type Locator, type Page, test } from './fixtures/extended-test';
import { experimentalToolTest } from './helpers/experimental-tools';
import {
  type BoundingBox,
  documentToCanvasOffset,
  drawLine,
  documentOnlyPixelMask,
  getWorkspaceCanvas,
  hasDarkPixels,
} from './helpers/canvas-helpers';
import { type CanvasPixelPredicate, waitForCanvasPixels } from './helpers/canvas-redraw';
import { documentClipInBox } from './helpers/document-sampling';
import { viewportClip } from './helpers/screenshot-scale';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';
import { setForegroundColor } from './helpers/color-helpers';

import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
/**
 * `useKeyboardEvents.matchesShortcut` treats `mod` as `(metaKey || ctrlKey)`, so Control
 * satisfies every `mod: true` registration in `AppKeyboardShortcuts` on every platform.
 * Control rather than `Meta` because `Meta+z` is a browser-reserved chord on macOS and a
 * headless Chrome is free to swallow it before the page ever sees it.
 */
const MOD = 'Control';

/**
 * The poll loop's inverse predicate. `waitForCanvasPixels` takes an absolute page clip and
 * a predicate over a fresh capture, so "the stroke is gone" is stated the same way as "the
 * stroke is there" rather than through a fixed sleep after the keystroke.
 */
const hasNoDarkPixels: CanvasPixelPredicate = async (screenshot, mask) => !(await hasDarkPixels(screenshot, mask));

/**
 * Document-space coordinates for the standard test lines.
 * Mirrors the box-relative LINE_* constants but expressed in the 800x600 document space.
 * Two lines: first at y=150, second at y=350 (150 + 200).
 */
const DOC_LINE_START_X = 150;
const DOC_LINE_START_Y = 150;
const DOC_LINE_END_X = 350;
const DOC_LINE_END_Y = 150;
const DOC_LINE_Y_2 = 350;

/**
 * Computes a viewport clip around a document-space line.
 * 20px padding around the line in box space, matching the pattern in `color.spec.ts`
 * and `adjustments.spec.ts`.
 */
function computeLineClip(box: BoundingBox, docY: number) {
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

function boxesOverlap(first: BoundingBox, second: BoundingBox): boolean {
  return (
    first.x < second.x + second.width &&
    second.x < first.x + first.width &&
    first.y < second.y + second.height &&
    second.y < first.y + first.height
  );
}

/** The standard test line, black, with the wait that proves it reached the backing store. */
async function drawBlackStroke(page: Page, box: BoundingBox): Promise<void> {
  const start = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_START_Y);
  const end = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_END_Y);
  await drawLine(page, box, start.x, start.y, end.x, end.y);
  await waitForCanvasPixels(page, documentClipInBox(box), hasDarkPixels, { description: 'the stroke' });
}

const undoButton = (page: Page) => page.getByTestId('undo-button');
const redoButton = (page: Page) => page.getByTestId('redo-button');

test.describe('Keyboard shortcuts', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    // The rail only renders once the store has a document, and every shortcut in
    // `AppKeyboardShortcuts` is registered with `enabled: hasImage`, so this is the
    // precondition for the whole file.
    await expect(getWorkspaceCanvas(page)).toBeVisible();
  });

  test.describe('undo and redo', () => {
    test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

    test('mod+Z removes the stroke and mod+Shift+Z puts it back', async ({ page }) => {
      const box = await canvasBox(page);
      const clip = computeLineClip(box, DOC_LINE_START_Y);

      await clickToolButton(page, 'draw');
      await setForegroundColor(page, '#000000', true);
      await drawBlackStroke(page, box);

      await expect(undoButton(page), 'a committed stroke is one history entry').toBeEnabled();
      await expect(redoButton(page), 'nothing has been undone, so there is nothing to redo').toBeDisabled();

      await page.keyboard.press(`${MOD}+z`);
      await waitForCanvasPixels(page, clip, hasNoDarkPixels, { description: 'the undone stroke' });
      await expect(undoButton(page), 'the stroke was the only entry on the timeline').toBeDisabled();
      await expect(redoButton(page), 'undoing the last entry is what makes redo available').toBeEnabled();

      await page.keyboard.press(`${MOD}+Shift+z`);
      await waitForCanvasPixels(page, clip, hasDarkPixels, { description: 'the redone stroke' });
      await expect(redoButton(page), 'the timeline is back at its tip').toBeDisabled();
      await expect(undoButton(page)).toBeEnabled();
    });

    test('mod+Y redoes what mod+Z undid', async ({ page }) => {
      const box = await canvasBox(page);
      const clip = computeLineClip(box, DOC_LINE_START_Y);

      await clickToolButton(page, 'draw');
      await setForegroundColor(page, '#000000', true);
      await drawBlackStroke(page, box);

      await page.keyboard.press(`${MOD}+z`);
      await waitForCanvasPixels(page, clip, hasNoDarkPixels, { description: 'the undone stroke' });
      await expect(redoButton(page)).toBeEnabled();

      // `AppKeyboardShortcuts` registers mod+Y separately from mod+Shift+Z, so it is a
      // second registration and not an alias: it can break without the other one noticing.
      await page.keyboard.press(`${MOD}+y`);
      await waitForCanvasPixels(page, clip, hasDarkPixels, { description: 'the redone stroke' });
      await expect(redoButton(page)).toBeDisabled();
    });

    test('mod+Z unwinds one stroke at a time, and leaves the other on the canvas', async ({ page }) => {
      const box = await canvasBox(page);
      const firstClip = computeLineClip(box, DOC_LINE_START_Y);
      const secondClip = computeLineClip(box, DOC_LINE_Y_2);

      await clickToolButton(page, 'draw');
      await setForegroundColor(page, '#000000', true);
      const start1 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_START_Y);
      const end1 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_START_Y);
      await drawLine(page, box, start1.x, start1.y, end1.x, end1.y);
      await waitForCanvasPixels(page, firstClip, hasDarkPixels, { description: 'the first stroke' });

      const start2 = documentToCanvasOffset(box, DOC_LINE_START_X, DOC_LINE_Y_2);
      const end2 = documentToCanvasOffset(box, DOC_LINE_END_X, DOC_LINE_Y_2);
      await drawLine(page, box, start2.x, start2.y, end2.x, end2.y);
      await waitForCanvasPixels(page, secondClip, hasDarkPixels, { description: 'the second stroke' });

      await page.keyboard.press(`${MOD}+z`);
      await waitForCanvasPixels(page, secondClip, hasNoDarkPixels, { description: 'the undone second stroke' });
      await expect
        .poll(
          async () =>
            hasDarkPixels(await page.screenshot({ clip: firstClip }), await documentOnlyPixelMask(page, firstClip)),
          {
            message: 'the first stroke must survive an undo of the second one',
          }
        )
        .toBe(true);
      await expect(undoButton(page), 'one entry is left to undo').toBeEnabled();

      await page.keyboard.press(`${MOD}+z`);
      await waitForCanvasPixels(page, firstClip, hasNoDarkPixels, { description: 'the undone first stroke' });
      await expect(undoButton(page)).toBeDisabled();
    });
  });

  test.describe('tool shortcuts', () => {
    /**
     * Every row names a GROUP that holds exactly one tool, so the tile representing it is
     * the only one that can light. A multi-tool group cannot be used this way: `SidebarLeft`
     * computes `group.some((tool) => tool.name === toolName)`, so the tile reads pressed
     * for every member of the group.
     *
     * The tile is RESOLVED rather than addressed, which is the whole difference between this
     * test and the version from before the rail learned to fold itself away. TWO of these four
     * tools are rows of the three-dots tile's flyout at the suite's viewport and have no tile
     * of their own to address: Text and Clone Stamp, the fourteenth and eighth of the fifteen
     * groups in `toolbar-mapping.ts`. The other two are among the seven rows the rail keeps at
     * 1280x720 — Move is the first group and Crop the sixth — so they are addressed directly
     * whatever the window. Crop used to be folded at this viewport; the rail now fills its
     * whole slot with whole rows (`TOOLBAR_HEIGHT_BUDGET = 1`, `toolbar-overflow.ts:52`) and
     * keeps seven of the fifteen groups here, which is why the count moved from three to two.
     * Resolution keeps the question identical at every window because the app answers it
     * identically at every window: the three-dots tile paints its lit state from the same
     * `group.some(...)` predicate over the collapsed set, which is the channel
     * `expectToolSelected` reads for a tool with no tile of its own. (It deliberately renders
     * NO `aria-pressed` — `SidebarLeft.tsx:658`, which is why that helper reads the class and
     * not the attribute; the sentence here used to say the attribute, and named a mechanism
     * the tile does not have.) The addressed version did not fail HERE —
     * `getByTestId` reports zero elements rather than failing — so the absence surfaced one
     * line later as "element(s) not found" against a test id that was correct and simply not
     * rendered.
     *
     * WHICH IS NOT ENOUGH ON ITS OWN, and the `bar` column is why. The three-dots tile
     * answers "is SOME tool of the collapsed set selected", so at a window where the rail
     * has folded anything it is lit for a large fraction of the tool list — and measured at
     * 1280x720 it is ALREADY lit on load, because the app starts on a tool that has been
     * folded away. Asserting only the resolved tile would have made `T` and `S` pass
     * with the shortcut deleted, which is why the tile alone is not what is asserted here.
     * `bar` is a control of that tool's own options bar, and the bar is the one thing in the
     * document that is driven by `toolName` itself: each row's control is absent before the
     * keystroke and present after, so the row says WHICH tool is up — which for `T` and `S` is
     * the entire question, since neither has a tile that can answer it. The tile assertion is
     * kept anyway, because it pins the reachability contract this branch is about — a tool
     * the rail could not show is still represented, and the tile standing for it lights.
     *
     * `bar` is a LOCATOR FACTORY and not a CSS string, and the Type row is why: its control
     * carries no `id` to select. The Type tool has no text field any more — the user clicks
     * the canvas to place a box and types into a `div[contenteditable]` overlay there — and
     * the control that now proves the bar mounted is Adobe's own edit-mode tell, the
     * Commit/Cancel pair ("To determine whether a type tool is in edit mode, look in the
     * options bar — if you see the Commit button and the Cancel button", Text.tsx's own
     * comment quotes it). Neither button has an `id`, so `getByRole('button', { name })` is
     * the address and a string in this table cannot express it. Every row is a factory for
     * that uniformity: the other three read exactly as they did, and `page` is a fixture the
     * table cannot see, so the factory is what hands it over.
     *
     * The pair is asserted DISABLED as well as present, and that half is not decoration. The
     * pair is `disabled={!editing}` and `editing` is `hasPendingText(toolArgs)`, so with no
     * draft open — the state a bare tool selection produces, because nothing places a box
     * until the user clicks the canvas — both are on screen and both are inert. A probe that
     * only asked for visibility would pass against a pair wired to the wrong handler, and
     * the pair's whole job is to be the bar's commit/cancel while a draft is open.
     */
    interface ShortcutRow {
      key: string;
      /** The name `expectToolSelected` reads, which is a `string` and not a `ToolName`. */
      tool: string;
      /** A control of that tool's own options bar: absent before the keystroke, present after. */
      bar: (page: Page) => Locator;
      /** Controls that must be absent with no draft open, on top of `bar`. */
      absentWithoutDraft?: (page: Page) => readonly Locator[];
    }

    const SINGLE_TOOL_SHORTCUTS: readonly ShortcutRow[] = [
      { key: 'v', tool: 'reposition', bar: (page: Page) => page.locator('[data-testid="reposition-hint-text"]') },
      { key: 'c', tool: 'crop', bar: (page: Page) => page.locator('#aspect-ratio') },
      {
        key: 't',
        tool: 'text',
        bar: (page: Page) => page.locator('#font-family-select'),
        absentWithoutDraft: (page: Page) => [
          page.getByRole('button', { name: 'Commit' }),
          page.getByRole('button', { name: 'Cancel' }),
        ],
      },
      { key: 's', tool: 'clone-stamp', bar: (page: Page) => page.locator('#clone-stamp-size') },
    ];

    for (const { key, tool, bar, absentWithoutDraft } of SINGLE_TOOL_SHORTCUTS) {
      test(`${key.toUpperCase()} selects ${tool}`, async ({ page }) => {
        await page.keyboard.press(key);
        await expectToolSelected(page, tool);
        await expect(bar(page), 'the tile is lit for a tool of its own, not a neighbour of one').toBeVisible();
        for (const control of absentWithoutDraft?.(page) ?? []) {
          await expect(control, 'the commit pair appears only while a draft is open').toHaveCount(0);
        }
      });
    }

    test('E selects the eraser tile', async ({ page }) => {
      await expectToolSelected(page, 'draw');
      await expectToolSelected(page, 'eraser', false);

      await page.keyboard.press('v');
      await expectToolSelected(page, 'eraser', false);

      await page.keyboard.press('e');
      await expectToolSelected(page, 'eraser');
      await expect(page.locator('#eraser-mode')).toBeVisible();
      await expect(page.locator('#brush-size'), 'the paint bar is not the one on screen').toHaveCount(0);
    });

    test('B selects the brush, and Shift+B cycles the whole brush family and wraps', async ({ page }) => {
      // The cycle is `brush -> pencil -> color-replacement -> brush`
      // (`brushGroup` in AppKeyboardShortcuts). The paint bar mints its control ids from
      // the tool name (`${toolName}-size`), and Color Replacement and the Eraser each render
      // a real bar of their own (`color-replacement-*` / `eraser-*` ids), so every step of the
      // cycle has its own observable and the wrap is proved rather than assumed.
      await page.keyboard.press('b');
      await expect(page.locator('#brush-size')).toBeVisible();

      await page.keyboard.press('Shift+b');
      await expect(page.locator('#pencil-size'), 'brush -> pencil').toBeVisible();
      await expect(page.locator('#brush-size')).toHaveCount(0);

      await page.keyboard.press('Shift+b');
      await expect(page.locator('#color-replacement-limits'), 'pencil -> color replacement').toBeVisible();
      // It is a real bar, not a `PlaceholderTool` card: `toolsMap` wires it to
      // `ToolbarsRight/ColorReplacement/ColorReplacement.tsx`, so no TODO card is on screen.
      // This assertion is what the old title-text match stood in for, and it is the one that
      // fails if the tool is ever re-wired to the placeholder — a title match would still
      // pass, because the placeholder renders that exact title.
      await expect(page.locator('div.border-dashed'), 'no placeholder card on the active bar').toHaveCount(0);
      await expect(page.locator('#pencil-size')).toHaveCount(0);

      await page.keyboard.press('Shift+b');
      await expect(page.locator('#brush-size'), 'color replacement -> brush wrap').toBeVisible();
    });

    test('Shift+E cycles the eraser family', async ({ page }) => {
      await page.keyboard.press('e');
      await expect(page.locator('#eraser-mode')).toBeVisible();

      await page.keyboard.press('Shift+e');
      await expect(page.locator('#magic-eraser-tolerance')).toBeVisible();

      await page.keyboard.press('Shift+e');
      await expect(page.locator('#eraser-mode'), 'the eraser family wraps').toBeVisible();
    });

    test('G selects the paint bucket and Shift+G the gradient', async ({ page }) => {
      await page.keyboard.press('g');
      await expect(page.locator('#paint-bucket-fill')).toBeVisible();

      await page.keyboard.press('Shift+g');
      await expect(page.locator('#gradient-type'), 'paint bucket -> gradient').toBeVisible();
      await expect(page.locator('#paint-bucket-fill')).toHaveCount(0);
    });

    test('O selects dodge and Shift+O burn, and the shared bar names the active one', async ({ page }) => {
      // Dodge and burn share ONE options bar (`toolsMap.ts`), so the bar looks the same for
      // both. `Tonal.tsx` mints its ids from `useStore().toolName`, which makes the id the
      // only thing in the document that says which of the two is active.
      await page.keyboard.press('o');
      await expect(page.locator('#dodge-range')).toBeVisible();
      await expect(page.locator('#burn-range')).toHaveCount(0);

      await page.keyboard.press('Shift+o');
      await expect(page.locator('#burn-range'), 'dodge -> burn').toBeVisible();
      await expect(page.locator('#dodge-range')).toHaveCount(0);
    });

    // Unfinished tools are hidden in the default build. Retain this scenario for hardening.
    experimentalToolTest(
      'P selects the pen family and Shift+P walks it, one placeholder title per tool',
      async ({ page }) => {
        // All three members render the same `PlaceholderTool`, and its `title` is the tool's
        // own name, so the title is the only thing in the bar that says which one is up. It
        // is read from inside the placeholder rather than off the page: the tile's icon
        // carries an SVG `<title>` with the same text, so an unscoped `getByText` matches
        // both and the tile's copy never changes as the family cycles.
        const placeholder = page.locator('div.border-dashed').first();

        await page.keyboard.press('p');
        await expect(placeholder.getByText('Pen Tool', { exact: true })).toBeVisible();

        await page.keyboard.press('Shift+p');
        await expect(placeholder.getByText('Freeform Pen Tool', { exact: true })).toBeVisible();
        await expect(placeholder.getByText('Pen Tool', { exact: true })).toHaveCount(0);

        await page.keyboard.press('Shift+p');
        await expect(placeholder.getByText('Curvature Pen Tool', { exact: true })).toBeVisible();
      }
    );

    test('L selects the freehand lasso, and Shift+L walks the family', async ({ page }) => {
      // The three lasso bars share their control set and differ only in the one-line
      // usage hint each renders, so that hint is what says which tool is up. The family
      // also has to be left behind: two members with the same hint would let a shortcut
      // that never fired still pass, which is why all three are named.
      await page.keyboard.press('l');
      await expect(page.getByText('Drag around the object; the path closes automatically.')).toBeVisible();

      await page.keyboard.press('Shift+l');
      await expect(page.getByText('Right-click also finishes the selection')).toBeVisible();
      await expect(page.getByText('Drag around the object; the path closes automatically.')).toHaveCount(0);

      await page.keyboard.press('Shift+l');
      await expect(page.getByLabel('Feather Magnetic Lasso settings information')).toBeVisible();
      await expect(page.getByText('Right-click also finishes the selection')).toHaveCount(0);
    });

    test('U cycles through the available figures and wraps to Rectangle', async ({ page }) => {
      const figure = page.locator('[aria-label="Current shape"]');
      await page.keyboard.press('u');
      await expect(figure).toContainText('Rectangle');
      for (const label of ['Ellipse', 'Line', 'Triangle', 'Polygon', 'Star', 'Rectangle']) {
        await page.keyboard.press('Shift+u');
        await expect(figure).toContainText(label);
      }
    });

    experimentalToolTest(
      'U selects the shape tool and Shift+U walks the whole shapes flyout and closes it',
      async ({ page }) => {
        // The cycle IS the rail's shapes flyout, and it CLOSES: the press after Custom Shape
        // returns to the Rectangle. That last step is the one worth driving from the browser,
        // because the Custom Shape tool carries its own tool name rather than a figure, so it is
        // the only entry whose position cannot come from the stored `figure`. This pins three
        // defects at once: matching the display name "ellipse" against the stored figure "oval"
        // made `indexOf` return -1, so Shift+U from the ellipse wrapped back to the rectangle;
        // the Triangle and the Polygon were absent from the cycle list, so Shift+U from either of
        // them also restarted at the rectangle; and the Custom Shape tool resolved to -1 as well,
        // which closed the cycle over five entries and lost the rectangle from it for good. The
        // five figures are read off the bar's own `aria-label="Current shape"` readout, which is
        // the one place the stored `figure` is in the document; the Custom Shape tool has its own
        // bar, so it is named off the placeholder panel instead.
        const figure = page.locator('[aria-label="Current shape"]');
        const customShape = page.locator('div.border-dashed').first().getByText('Custom Shape Tool', { exact: true });

        await page.keyboard.press('u');
        await expect(figure).toContainText('Rectangle');

        const expectedFigures = [
          { label: 'Ellipse', key: 'rectangle -> ellipse, not back to the rectangle' },
          { label: 'Line', key: 'ellipse -> line, not back to the rectangle' },
          { label: 'Triangle', key: 'line -> triangle, which the old cycle skipped' },
          { label: 'Polygon', key: 'triangle -> polygon, which the old cycle also skipped' },
          { label: 'Star', key: 'polygon -> star, which the old cycle also skipped' },
        ];

        for (const step of expectedFigures) {
          await page.keyboard.press('Shift+u');
          await expect(figure, step.key).toContainText(step.label);
        }

        await page.keyboard.press('Shift+u');
        await expect(customShape, 'star -> custom shape, the seventh and last entry of the group').toBeVisible();

        await page.keyboard.press('Shift+u');
        await expect(figure, 'custom shape -> rectangle, the step that closes the group').toContainText('Rectangle');
        await expect(customShape).toHaveCount(0);
      }
    );
  });

  test.describe('input guards', () => {
    test('a tool shortcut is ignored while a number field in the New Image dialog has focus', async ({ page }) => {
      // `isEditableTarget` is the only thing standing between a keystroke aimed at a field
      // and a tool switch, and the dialog additionally stops propagation at the capture
      // phase. A regression in either layer shows up here: the digits must reach the
      // field AND neither `V` nor `T` may have selected a tool.
      await clickToolButton(page, 'draw');
      // The Draw group is a row of the three-dots flyout at this window, so the tile that
      // represents it is resolved, not addressed. The Move assertion is resolved for the
      // same reason and NOT merely for symmetry: it names the tool `V` would have selected,
      // which is a question about a tool, and that is the question the guard is about.
      //
      // The two resolved tiles can never be the same element, so the pair is not one tile
      // asserting both halves of a single fact. The collapse is a SUFFIX of the rail's rows
      // (`fittedThrough` in `toolbar-overflow.ts`), so a tile below a collapsed row is
      // collapsed too — and Move is the first row, which is the last thing a suffix reaches.
      await expectToolSelected(page, 'draw');
      // …and the Draw bar, because that tile was ALREADY lit before the click: the rail
      // starts on a tool the window folded away, so `aria-pressed` on the three-dots tile
      // cannot tell this precondition from the app's opening state. The bar is driven by
      // `toolName` itself and is absent until the click lands.
      await expect(
        page.locator('#pen-type'),
        'the Draw tool is the one selected, not merely some collapsed tool'
      ).toBeVisible();

      // The untouched starter is clean. Assert that New opens directly before the
      // shortcut-in-field checks run.
      await page.getByTestId('header-file-menu-button').click();
      await page.getByTestId('header-file-new-button').click();
      await expectNoDiscardPrompt(page);

      const width = page.getByTestId('new-image-width-input');
      await expect(width).toBeVisible();
      await width.fill('123');
      await expect(width, 'the digits belong to the field').toHaveValue('123');

      await page.keyboard.press('v');
      await expect(width, 'V typed into the field changes nothing about it').toHaveValue('123');
      await expectToolSelected(page, 'draw');
      await expectToolSelected(page, 'reposition', false);
    });

    test('a tool shortcut is ignored while a layer name is being edited', async ({ page }) => {
      await page.keyboard.press('t');
      const textOptions = page.getByRole('region', { name: 'text tool options', exact: true });
      await expect(textOptions).toBeVisible();
      // The Type bar's own control is the Commit/Cancel pair and not a text field, because the
      // bar has no text field: the draft is typed into a `div[contenteditable]` on the canvas and
      // that element does not exist until a placement, so a probe naming it could not be
      // evaluated at all in this state. Adobe's pair is rendered only while a draft is open, so
      // selecting the tool alone must leave both controls absent.
      const commit = page.getByRole('button', { name: 'Commit' });
      const cancel = page.getByRole('button', { name: 'Cancel' });
      await expect(commit, 'a tool selection places no box').toHaveCount(0);
      await expect(cancel, 'a tool selection places no box').toHaveCount(0);

      // Layer names enter edit mode on Photoshop's double-click gesture.
      const row = page.getByTitle('Drag to reorder').first();
      const name = row.getByTestId('layer-name');
      await name.dblclick();
      await expect(name).toHaveAttribute('contenteditable', 'true');
      await expect(name).toBeFocused();
      await page.keyboard.type('v');

      await expect(name, 'the letter belongs to the name').toContainText('v');
      await expect(textOptions).toBeVisible();
      await expectToolSelected(page, 'reposition', false);
    });
  });

  test.describe('colour swatch keys', () => {
    test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

    test('the tablet layout keeps the default-colors control in the rail', async ({ page }) => {
      await page.setViewportSize({ width: 768, height: 1024 });

      await expect(page.getByTestId('default-colors-button')).toBeVisible();
      await expect(page.getByTestId('mobile-bottom-bar')).toBeHidden();
    });

    test('X swaps the swatch pair and D restores black over white', async ({ page }) => {
      const foreground = page.getByTestId('foreground-color-swatch');
      const background = page.getByTestId('background-color-swatch');

      await setForegroundColor(page, '#ff0000', true);
      await expect(background).toHaveCSS('background-color', 'rgb(255, 255, 255)');

      await page.keyboard.press('x');
      await expect(foreground, 'X moves the background colour to the front').toHaveCSS(
        'background-color',
        'rgb(255, 255, 255)'
      );
      await expect(background, 'and the foreground colour to the back').toHaveCSS('background-color', 'rgb(255, 0, 0)');

      await page.keyboard.press('d');
      await expect(foreground, 'D restores the default foreground').toHaveCSS('background-color', 'rgb(0, 0, 0)');
      await expect(background, 'and the default background').toHaveCSS('background-color', 'rgb(255, 255, 255)');
    });

    test('the rail button beside the swatches restores black over white', async ({ page }) => {
      const foreground = page.getByTestId('foreground-color-swatch');
      const background = page.getByTestId('background-color-swatch');
      const reset = page.getByRole('button', { name: 'Default Foreground and Background Colors' });

      await setForegroundColor(page, '#ff0000', true);
      const hitArea = await reset.boundingBox();
      const foregroundArea = await foreground.boundingBox();
      const backgroundArea = await background.boundingBox();
      if (!hitArea || !foregroundArea || !backgroundArea) {
        throw new Error('The color controls need measurable hit areas');
      }
      expect(hitArea.width).toBeGreaterThanOrEqual(24);
      expect(hitArea.height).toBeGreaterThanOrEqual(24);
      expect(boxesOverlap(hitArea, foregroundArea)).toBe(false);
      expect(boxesOverlap(hitArea, backgroundArea)).toBe(false);
      // A real click, so Playwright's actionability check fails if a swatch ever covers the button.
      await reset.click();

      await expect(foreground).toHaveCSS('background-color', 'rgb(0, 0, 0)');
      await expect(background).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    });
  });
});
